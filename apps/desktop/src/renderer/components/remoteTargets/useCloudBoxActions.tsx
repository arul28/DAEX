import { useCallback, useRef, useState, type ReactNode } from "react";
import {
  capitalizeCloudPhrase,
  cloudCatalogOf,
  cloudShapeFor,
  type CloudMachine,
  type CloudMachineActionArgs,
  type CloudMachineActionKind,
  type CloudMachineActionResult,
  type CloudShapeId,
} from "../../../shared/adeCloud";
import {
  ACCOUNT_MACHINE_FORGET_CONFIRM_LABEL,
  ACCOUNT_MACHINE_REMOVE_CONFIRM_LABEL,
  accountMachineDisplayName,
  ACCOUNT_MACHINE_FORGET_CONFIRM_BODY,
  accountMachineForgetConfirmTitle,
  accountMachineForgottenToast,
  ACCOUNT_MACHINE_REMOVE_CONFIRM_BODY,
  accountMachineRemoveConfirmTitle,
  accountMachineRemovedToast,
} from "../../../shared/accountDirectory";
import { captureError, wasReportedToSentry } from "../../../shared/sentry/capture";
import type { AdeAccountMachine } from "../../../shared/types/account";
import { scoutsLivingOnDeviceWarning } from "../../state/botsStore";
import type { AttentionItem } from "../../../shared/types/attention";
import { showToast } from "../app/toast/toastStore";
import { confirmDialog, Dialog } from "../ui/dialog";
import { Banner } from "../ui/notice";
import { noticeTone } from "../ui/notice/noticeTones";
import { machineErrorText } from "../../lib/machineErrorText";
import { cloudBoxWork, type CloudBoxWork } from "./cloudMachineModel";
import { useCloudMachines } from "./useCloudMachines";
import { cloudUnitWords } from "../../../shared/cloudUnitWords";
import type { CloudLaneMachine } from "../../../shared/cloudLaneLaunch";
import { cloudAllSizes, cloudMemoryDownText, cloudSizeShortLabel, cloudTierHoldsDisk, cloudTierKindOf, cloudTierOfMachine, cloudTierRateLabel, cloudTierShapeLabel, type CloudSizeId } from "../../../shared/cloudTiers";
import { cloudAdsViewOf, cloudPricingOf, cloudRateText, cloudTierRatePair } from "../../../shared/cloudAdPriceWords";
import { BRAND } from "../../../shared/brand";
import { noteCloudPersonStart } from "../../state/cloudAdsSent";

/** What one box is doing in the list right now, shown on its card. */
export type CloudBoxPending = CloudMachineActionKind | "remove";

export type CloudBoxActionError = {
  message: string;
  blocker: CloudMachineActionResult["blocker"];
  /** At the plan's computer limit: the refusal's computers, for the limit card. */
  computerLimit?: CloudMachineActionResult["computerLimit"];
};

/** One box's context in the list: its ADE row (if it has one) and what runs on it. */
export type CloudBoxContext = {
  box: CloudMachine;
  name: string;
  /** The account row the box is, or null for a box not (or no longer) in ADE. */
  accountMachine: AdeAccountMachine | null;
  /** This computer's saved connection to it, removed with it. */
  targetId: string | null;
  work: CloudBoxWork;
  /** The account list was read, so a null `accountMachine` really means "not in ADE". */
  accountKnown: boolean;
};

/**
 * A box's context from its account row (if any): the row's name wins, then
 * the provider's name, then the instance id. `name` overrides it (a saved
 * connection's own name).
 */
export function cloudBoxContext(args: {
  box: CloudMachine;
  accountMachine: AdeAccountMachine | null;
  targetId: string | null;
  activityItems: readonly AttentionItem[];
  accountKnown: boolean;
  name?: string | null;
}): CloudBoxContext {
  const { box, accountMachine } = args;
  return {
    box,
    name: args.name ?? (accountMachine ? accountMachineDisplayName(accountMachine) : null) ?? (box.name?.trim() || box.instanceId),
    accountMachine,
    targetId: args.targetId,
    work: cloudBoxWork(accountMachine, args.activityItems),
    accountKnown: args.accountKnown,
  };
}

const PENDING_LABELS: Record<CloudBoxPending, string> = {
  sleep: "Putting it to sleep…",
  wake: "Waking it…",
  resize: "Resizing. The computer restarts…",
  backup: "Backing up. On a big disk this takes a few minutes…",
  delete: "Deleting the computer…",
  update: "Updating. It restarts…",
  "sign-in": "Signing in…",
  remove: `Removing it from ${BRAND.NAME}…`,
};

export function cloudPendingLabel(pending: CloudBoxPending): string {
  return PENDING_LABELS[pending];
}

function chatsLine(count: number | null, name: string): string {
  if (count == null) return `${BRAND.NAME} can't see from here if a chat is running on ${name}.`;
  return `${count === 1 ? "A chat is" : `${count} chats are`} running on ${name}.`;
}

/** What is running where a Sleep was asked for: chats (the machine list, a chat header) or the CLI session whose header it is. */
export type CloudSleepRunning = "chats" | "session";

/**
 * Asks before a sleep when chats are running on the computer: sleep freezes
 * everything, so a turn in progress may fail. True with nothing running.
 * Every Sleep asks this way (the machine list, a cloud lane's chat or CLI
 * session header). `running` is null when the window can't tell: it asks then too.
 */
export async function confirmCloudSleep(name: string, running: number | null, what: CloudSleepRunning = "chats", mac = false): Promise<boolean> {
  if (running != null && running <= 0) return true;
  // A Mac's sleep is its stop: its drive is saved, and the next message starts a new Mac with it.
  if (mac) {
    return await confirmDialog({
      title: `Stop ${name}?`,
      message: what === "session"
        ? `This session is running on ${name}. Stopping ends everything on the Mac, so its work in progress may not finish. The drive is saved; your next message starts the Mac again.`
        : `${chatsLine(running, name)} Stopping ends the turns in progress, and they show as Stopped. The drive is saved; your next message starts the Mac again.`,
      confirmLabel: "Stop",
    });
  }
  return await confirmDialog({
    title: `Sleep ${name}?`,
    message: what === "session"
      ? `This session is running on ${name}. Sleep stops everything on the computer, so its work in progress may not finish. It uses no credits while asleep.`
      : `${chatsLine(running, name)} Sleep stops the turns in progress first, and they show as Stopped. Send again after it wakes. It uses no credits while asleep.`,
    confirmLabel: "Sleep",
  });
}

/**
 * One box action through this desktop's main process. ADE Cloud's refusals
 * come back as results; a throw is the IPC itself, logged and turned into a
 * refusal. Null when this window has no route to ADE Cloud.
 */
export async function callCloudMachineAction(input: CloudMachineActionArgs): Promise<CloudMachineActionResult | null> {
  const machineAction = window.ade?.cloud?.machineAction;
  if (!machineAction) return null;
  try {
    return await machineAction(input);
  } catch (error) {
    captureError(error, { fingerprint: ["cloud", "machine_action_ipc"], handled: true });
    return { ok: false, blocker: null, message: machineErrorText(error) };
  }
}

/**
 * Sleep, wake, resize, back up and Delete computer for the ADE Cloud group,
 * and Remove from account / Forget for the other account machines, with the
 * confirmations each one needs. A live cloud computer gets neither Remove
 * nor Forget: Delete computer is how it leaves the account.
 *
 * The box actions go to ADE Cloud through this desktop's main process, and
 * Remove / Forget to the account directory; all are account level, so
 * nothing here takes a pin.
 */
export function useCloudBoxActions(args: {
  /** Read the boxes again. */
  refresh: () => void;
  /** Read the account's machines again. */
  onAccountChanged?: () => void;
  /** Forget this computer's saved connection to a machine that left ADE. */
  forgetTarget: (targetId: string) => Promise<void>;
}) {
  const { refresh, onAccountChanged, forgetTarget } = args;
  const [pendingById, setPendingById] = useState<Record<string, CloudBoxPending>>({});
  const [errorById, setErrorById] = useState<Record<string, CloudBoxActionError>>({});
  const [resizing, setResizing] = useState<CloudBoxContext | null>(null);

  const setPending = useCallback((instanceId: string, pending: CloudBoxPending | null) => {
    setPendingById((current) => {
      const next = { ...current };
      if (pending) next[instanceId] = pending;
      else delete next[instanceId];
      return next;
    });
  }, []);
  const setError = useCallback((instanceId: string, error: CloudBoxActionError | null) => {
    setErrorById((current) => {
      if (!error && !(instanceId in current)) return current;
      const next = { ...current };
      if (error) next[instanceId] = error;
      else delete next[instanceId];
      return next;
    });
  }, []);

  const run = useCallback(async (
    ctx: CloudBoxContext,
    action: CloudMachineActionKind,
    extra: { shape?: CloudShapeId; disk?: number; computerIdle?: boolean } = {},
  ): Promise<CloudMachineActionResult | null> => {
    if (!window.ade?.cloud?.machineAction) return null;
    const { instanceId } = ctx.box;
    setPending(instanceId, action);
    setError(instanceId, null);
    let result: CloudMachineActionResult | null;
    try {
      // Every wake here is a person's Wake or Start (a row's menu, a card, a parked row): Pricing v3 counts it as use.
      if (action === "wake") await noteCloudPersonStart(instanceId);
      result = await callCloudMachineAction({
        instanceId,
        action,
        ...extra,
        ...(action === "delete" ? { machineKey: ctx.accountMachine?.machineKey ?? null } : {}),
      });
    } finally {
      setPending(instanceId, null);
    }
    if (!result) return null;
    if (result.ok) {
      const title = action === "resize" && extra.disk !== undefined && extra.shape === undefined
        ? `Growing the disk of ${ctx.name}`
        : toastTitle(action, ctx.name);
      showToast({ tone: "success", title, message: result.message, replayMask: { title: true } });
    } else {
      setError(instanceId, { message: result.message, blocker: result.blocker, computerLimit: result.computerLimit ?? null });
    }
    refresh();
    return result;
  }, [refresh, setError, setPending]);

  /**
   * Grows the disk to `toGb` at the same size, once the person agrees to the
   * restart it takes. That agreement is what `computerIdle` tells the server:
   * without it, a grow waits for the computer to be idle. The server's answer,
   * with its `diskRefusal` when refused; null when the person said no.
   */
  const growDisk = useCallback(async (ctx: CloudBoxContext, toGb: number): Promise<CloudMachineActionResult | null> => {
    const ok = await confirmDialog({
      title: `Grow the disk of ${ctx.name} to ${toGb} GB?`,
      message: `${ctx.name} restarts to grow its disk, so everything running on it stops: a chat turn in progress may fail and need a retry. It is back in a few minutes. A disk can't shrink later.`,
      confirmLabel: "Grow the disk",
    });
    if (!ok) return null;
    return await run(ctx, "resize", { disk: toGb, computerIdle: true });
  }, [run]);

  // Machine keys with a removal running (its confirmation included), so a second click starts nothing.
  const removing = useRef(new Set<string>());
  /**
   * Remove from account: the machine is signed out of DAEX and its row goes
   * on every device, and this computer's saved connection with it. Never
   * offered for a live cloud computer (Delete computer is the way).
   */
  const removeFromAde = useCallback(async (input: {
    machine: AdeAccountMachine;
    name: string;
    targetId: string | null;
    onError: (message: string) => void;
  }) => {
    const key = input.machine.machineKey;
    if (removing.current.has(key)) return;
    removing.current.add(key);
    try {
      const scoutWarning = scoutsLivingOnDeviceWarning(input.machine.deviceId);
      const ok = await confirmDialog({
        title: accountMachineRemoveConfirmTitle(input.name),
        message: ACCOUNT_MACHINE_REMOVE_CONFIRM_BODY,
        children: scoutWarning
          ? <Banner layout="inline" model={{ id: "machine-remove-scouts", tone: "warning", title: scoutWarning }} />
          : undefined,
        confirmLabel: ACCOUNT_MACHINE_REMOVE_CONFIRM_LABEL,
        destructive: true,
        size: "md",
      });
      if (!ok) return;
      const removeMachine = window.ade?.account?.removeMachine;
      if (!removeMachine) return;
      try {
        await removeMachine(input.machine.machineKey);
        if (input.targetId) {
          await forgetTarget(input.targetId).catch((error: unknown) =>
            captureError(error, { fingerprint: ["cloud", "forget_removed_target"], handled: true }));
        }
        showToast({ tone: "success", title: accountMachineRemovedToast(input.name), replayMask: { title: true } });
      } catch (error) {
        if (!wasReportedToSentry(error)) {
          captureError(error, { fingerprint: ["cloud", "remove_from_ade"], handled: true });
        }
        input.onError(machineErrorText(error));
      } finally {
        onAccountChanged?.();
        refresh();
      }
    } finally {
      removing.current.delete(key);
    }
  }, [forgetTarget, onAccountChanged, refresh]);

  /**
   * Forget: the machine leaves the list on every device and stays signed in;
   * this computer drops its saved connection to it. Also the cleanup for a
   * cloud row whose computer was deleted on the provider's side.
   */
  const forgetFromAccount = useCallback(async (input: {
    machine: AdeAccountMachine;
    name: string;
    targetId: string | null;
    /** The row is a box deleted on the provider site: only its entry is left. */
    deletedOnCloud?: boolean;
    onError: (message: string) => void;
  }) => {
    const key = input.machine.machineKey;
    if (removing.current.has(key)) return;
    removing.current.add(key);
    try {
      const ok = await confirmDialog({
        title: accountMachineForgetConfirmTitle(input.name),
        message: input.deletedOnCloud
          ? `${input.name} was deleted on ${BRAND.CLOUD_NAME}, so it no longer exists. This takes its entry off your machine list on every device.`
          : ACCOUNT_MACHINE_FORGET_CONFIRM_BODY,
        confirmLabel: ACCOUNT_MACHINE_FORGET_CONFIRM_LABEL,
        size: "md",
      });
      if (!ok) return;
      const forgetMachine = window.ade?.account?.forgetMachine;
      if (!forgetMachine) return;
      try {
        await forgetMachine(input.machine.machineKey);
        if (input.targetId) {
          await forgetTarget(input.targetId).catch((error: unknown) =>
            captureError(error, { fingerprint: ["cloud", "forget_forgotten_target"], handled: true }));
        }
        showToast({ tone: "success", title: accountMachineForgottenToast(input.name), replayMask: { title: true } });
      } catch (error) {
        captureError(error, { fingerprint: ["cloud", "forget_from_account"], handled: true });
        input.onError(machineErrorText(error));
      } finally {
        onAccountChanged?.();
        refresh();
      }
    } finally {
      removing.current.delete(key);
    }
  }, [forgetTarget, onAccountChanged, refresh]);

  const updateBox = useCallback(async (ctx: CloudBoxContext) => {
    const ok = await confirmDialog({
      title: `Update ${ctx.name}?`,
      message: `${ctx.name} restarts on the current ${BRAND.NAME} now. Its files and repos stay; running chats, terminals and processes stop. It also updates itself when it's idle or asleep.`,
      confirmLabel: "Update",
    });
    if (ok) await run(ctx, "update");
  }, [run]);

  const dialog: ReactNode = resizing ? (
    <CloudResizeDialog
      ctx={resizing}
      onCancel={() => setResizing(null)}
      onResize={(shape) => {
        const ctx = resizing;
        setResizing(null);
        void run(ctx, "resize", { shape });
      }}
    />
   ) : null;

  return {
    pendingById,
    errorById,
    dismissError: (instanceId: string) => setError(instanceId, null),
    /** Shows a failure of an action run outside this hook (a lane job) where its own failures show. */
    reportError: (instanceId: string, message: string) => setError(instanceId, { message, blocker: null }),
    wake: (ctx: CloudBoxContext) => run(ctx, "wake"),
    /** The person's update, with its confirm: Retry on a failed update line. */
    update: updateBox,
    removeFromAde,
    forgetFromAccount,
    /** Opens the Resize dialog (rendered by `dialog`). */
    resize: (ctx: CloudBoxContext) => setResizing(ctx),
    growDisk,
    dialog,
  };
}

function toastTitle(action: CloudMachineActionKind, name: string): string {
  switch (action) {
    case "sleep":
      return `${name} is asleep`;
    case "wake":
      return `${name} is waking`;
    case "resize":
      return `Resized ${name}`;
    case "backup":
      return `Backed up ${name}`;
    case "delete":
      return `Deleted ${name}`;
    case "update":
      return `Updating ${name}`;
    case "sign-in":
      return `${name} is signed in`;
  }
}

/**
 * Pick a new size. The box restarts to change it: files stay, running work
 * stops. Said plainly every time, and louder when Activity shows chats running.
 */
function CloudResizeDialog({
  ctx,
  onCancel,
  onResize,
}: {
  ctx: CloudBoxContext;
  onCancel: () => void;
  onResize: (shape: CloudShapeId) => void;
}) {
  const { box, name, work } = ctx;
  const [picked, setPicked] = useState<CloudSizeId | null>(null);
  const machines = useCloudMachines(true);
  const account = machines.result?.account;
  const words = cloudUnitWords(account);
  const priced = cloudPricingOf(account) != null;
  const laneOnCloud = Boolean(
    box.runnerLaneId
    && machines.result?.state === "ok"
    && machines.result.machines.some((entry) => (entry as CloudLaneMachine).lane?.laneId === box.runnerLaneId),
  );
  // A computer a chat or a lane on DAEX Cloud borrowed pays the full price, ads or not.
  const view = box.runnerChatInstanceIds?.length || laneOnCloud ? null : cloudAdsViewOf(account);
  // A resize keeps the kind: that kind's offered sizes, and the one it runs at.
  const all = cloudAllSizes(cloudCatalogOf(account));
  const current = cloudTierOfMachine(box, all);
  const sizes = all.filter((size) => size.type === cloudTierKindOf(box.type) && (size.offered || size.id === current?.id));
  const holds = (size: (typeof sizes)[number]) => cloudTierHoldsDisk(size, box.resources?.diskGb, { type: box.type, cpu: box.resources?.cpu, memoryGb: box.resources?.memoryGb });
  // Only a bigger one is picked for them: less memory is a choice the person makes.
  const memoryNow = box.resources?.memoryGb ?? null;
  const choice = sizes.find((size) => size.id === picked)
    ?? sizes.find((size) => memoryNow != null && size.memoryGb > memoryNow && holds(size))
    ?? null;
  const lessMemory = choice && choice.id !== current?.id ? cloudMemoryDownText(memoryNow, choice) : null;
  const choiceShape = choice && cloudShapeFor(choice);
  const running = work.runningChats > 0;
  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open) onCancel(); }}
      title={`Resize ${name}`}
      description={`${name} restarts to change size. Its files stay; running chats, terminals and processes stop, and it is usually back in a few minutes.`}
      size="sm"
      actions={[
        {
          label: running ? "Resize anyway" : "Resize",
          onClick: () => { if (choiceShape) onResize(choiceShape.id); },
          disabled: !choiceShape || choice?.id === current?.id,
          autoFocus: true,
        },
        { label: "Cancel", onClick: onCancel, variant: "secondary" },
      ]}
    >
      <div style={{ display: "grid", gap: 10 }}>
        {running ? (
          <Banner layout="inline" model={{ id: "cloud-resize-running", tone: "warning", title: chatsLine(work.runningChats, name), detail: "Resizing stops them. Wait for them to finish, or resize anyway." }} />
        ) : null}
        <div role="radiogroup" aria-label="Size" className="ade-cx-cloud-shapes">
          {sizes.map((size) => {
            const isCurrent = size.id === current?.id;
            const fits = isCurrent || holds(size);
            return (
              <button
                key={size.id}
                type="button"
                role="radio"
                aria-checked={size.id === choice?.id}
                className="ade-cx-cloud-shape"
                data-current={isCurrent ? "true" : undefined}
                disabled={!fits}
                title={fits ? undefined : `Its disk is ${box.resources?.diskGb} GB; this size holds ${size.diskMaxGb} GB`}
                onClick={() => setPicked(size.id)}
              >
                <span className="ade-cx-cloud-shape-size kit-num">{`${cloudSizeShortLabel(size)} · ${cloudTierShapeLabel(size)}`}</span>
                <span className="ade-cx-cloud-shape-price kit-num">{priced ? cloudRateText(cloudTierRatePair(size), view, words) : capitalizeCloudPhrase(cloudTierRateLabel(size, words))}</span>
                {isCurrent ? <span className="kit-tag">Now</span> : null}
              </button>
            );
          })}
        </div>
        {lessMemory ? <p role="status" style={{ margin: 0, fontSize: 12, color: noticeTone("warning").text }}>{lessMemory}</p> : null}
      </div>
    </Dialog>
  );
}
