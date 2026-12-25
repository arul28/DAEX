/**
 * Brain actions for borrowed DAEX Cloud runners (`cloud.runner_ensure`,
 * `cloud.runner_status`, `cloud.runner_stop`).
 *
 * A local chat stays 100% local while borrowing a private DAEX Cloud computer
 * (Linux in any tier, or Mac) to run App Control, screens, shells, or
 * emulators. Ownership is always bound to the host-stamped caller chat
 * (`readApproval(args).chatSessionId`) for agent callers so an agent can never
 * borrow or stop another chat's runner.
 *
 * Every spend (create or wake) and permanent delete goes through the same
 * `approve()` gate and saved always-allow rules as
 * `lane_launch`, `wake`, and `delete`.
 */

import { randomUUID } from "node:crypto";
import {
  cloudShapeHolds,
  cloudShapeLacksKind,
  type CloudCatalog,
  type CloudComputerOs,
  type CloudComputerShape,
  type CloudLaunchRecord,
  type CloudRunnerLaunchRequest,
  type CloudTierId,
} from "../../../../../account-directory/src/cloud/contract";
import {
  CLOUD_OUT_OF_HOURS_MESSAGE,
  cloudCatalogOf,
  cloudHoursRate,
  cloudMachineKindOf,
  cloudOutOfHours,
  cloudShapeFor,
  describeCloudHoursUse,
  describeCloudMachineSize,
  formatCloudHoursRate,
  type CloudAccountState,
  type CloudAgentAlwaysAllowOs,
  type CloudAgentMaker,
  type CloudMachine,
  type CloudMachineKind,
  type CloudMachinesResult,
} from "../../../shared/adeCloud";
import { cloudAdsViewOf } from "../../../shared/cloudAdPriceWords";
import type { CloudApiClient } from "../../../shared/cloudApiClient";
import { CLOUD_MAC_NAME, cloudMacOfferOf, cloudMacRateText, isCloudMacMachine } from "../../../shared/cloudMac";
import { CLOUD_TIER_IDS, cloudTier, cloudTierOfMachine, cloudTiers, isCloudTierId } from "../../../shared/cloudTiers";
import { cloudUnitWords } from "../../../shared/cloudUnitWords";
import { WOKEN_MACHINE_STILL_STARTING, wokenMachineConnectWaitMs } from "../../../shared/wokenMachine";
import { BRAND } from "../../../shared/brand";
import { DEVICE_PLACE_CLOUD_LINUX, DEVICE_PLACE_CLOUD_MAC, isDevicePickKind } from "../../../shared/devicePicks";
import { AdeExpectedError } from "../../../shared/expectedError";
import type { PermissionLevel } from "../../../shared/permissionLadder";
import type { CloudApproval, CloudDeviceWork } from "./cloudAgentActions";
import { readApproval, record, text } from "./cloudActionArgs";
import type { CloudLogger } from "./cloudProvider";
import type { createCloudMachines } from "./cloudMachines";
import { ANDROID_CLOUD_SIZE } from "../devicePicks/devicePlaces";

const LINUX_READY_TIMEOUT_MS = 3 * 60_000;
// Fits inside `CLOUD_RUNNER_ENSURE_TIMEOUT_MS` (30 min: 5m approval + 6m startLaunch POST + 12m Mac launch poll + 6m connect + 1m headroom);
// if a queued Mac launch still hasn't finished by deadline, we cancel it on the server so
// it doesn't finish later and bill unattached.
const MAC_READY_TIMEOUT_MS = 12 * 60_000;
const POLL_MS = 2_000;

type InFlightRunnerPromise = Promise<CloudRunnerSummary & { created: boolean; woke: boolean }>;

// Shared across `buildCloudRunnerActions` calls (the RPC server rebuilds cloud action
// bundles per call), keyed by account scope + chat + OS so parallel tool commands never
// race to open duplicate approval cards. Callers without `accountScope` fall back to a
// WeakMap scoped to their `machines` handle so isolated unit tests don't collide.
const sharedInFlightByAccount = new Map<string, InFlightRunnerPromise>();
const fallbackInFlightByMachines = new WeakMap<object, Map<string, InFlightRunnerPromise>>();

const RUNNER_PERSON_PLACE =
  `Run it from a ${BRAND.NAME} chat so ${BRAND.NAME} can ask you, or manage runners in Settings › ${BRAND.CLOUD_NAME}.`;

export type CloudRunnerApproveFn = (
  approval: CloudApproval,
  card: {
    action: "spend" | "delete" | "person_only";
    title: string;
    question?: string;
    body: string | (() => Promise<string>);
    confirm: string;
    confirmDetail?: string;
    madeByThisChat?: boolean;
    newMachine?: boolean;
    personPlace?: string;
    usesHours?: false;
    macStart?: boolean;
    laneStart?: {
      os: CloudAgentAlwaysAllowOs;
      projectOrigin: string | null;
      specsLine: string;
      detailLine?: string | null;
      macOffered?: boolean;
    };
    launchId?: string | null;
    deviceWork?: CloudDeviceWork | null;
    running?: boolean;
  },
) => Promise<{
  maker: CloudAgentMaker | null;
  choice: "confirm" | "alternative";
}>;

export type CloudRunnerActionDeps = {
  /** Stable account identifier for process-wide deduplication across rebuilt RPC action bundles. */
  accountScope?: (() => string | null) | null;
  machines: ReturnType<typeof createCloudMachines>;
  readMachines: () => Promise<CloudMachinesResult>;
  api: () => CloudApiClient | null;
  approve: CloudRunnerApproveFn;
  newComputerCheck: (sizeId?: string | null, os?: "mac" | null) => Promise<CloudAccountState | null>;
  outsideAgentCheck: (approval: CloudApproval, known?: CloudAccountState | null) => Promise<void>;
  readDefaultTier: () => CloudTierId | null;
  permissionLevel?: (chatSessionId: string) => PermissionLevel | null | Promise<PermissionLevel | null>;
  notice?: (chatSessionId: string, message: string) => void;
  declineError?: (message: string) => Error;
  projectOriginUrl?: (() => string | null) | null;
  isOnCloudComputer?: () => boolean;
  logger?: CloudLogger;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

export type CloudRunnerSummary = {
  instanceId: string;
  machineKey: string | null;
  name: string;
  os: CloudComputerOs;
  /** Its lane size; null for a Mac, and for a Linux size with no tier (`shape` says it). */
  size: CloudTierId | null;
  /** A Linux runner's own kind, CPU and memory; absent on a Mac, or when the server doesn't say. */
  shape?: CloudComputerShape;
  state: CloudMachine["state"];
  status: string;
  projectOrigin: string | null;
};

export type CloudRunnerStopItem = {
  instanceId: string;
  ok: boolean;
  action: "sleep" | "delete";
  error?: string;
};

function resolveChatSessionId(args: Record<string, unknown>): string {
  const approval = readApproval(args);
  // Agents always stay strictly scoped to their own host-stamped chat session.
  if (approval.by === "agent") {
    if (!approval.chatSessionId) {
      throw new AdeExpectedError(`A ${BRAND.CLOUD_NAME} runner must be started from a chat session.`, "user");
    }
    return approval.chatSessionId;
  }
  const explicit = text(args, "chatSessionId");
  if (!explicit) {
    throw new AdeExpectedError(`Name the chat session (chatSessionId) to manage its ${BRAND.CLOUD_NAME} runner.`, "user");
  }
  return explicit;
}

function summarizeRunner(box: CloudMachine, all: CloudMachinesResult): CloudRunnerSummary {
  const os: CloudComputerOs = box.os === "mac" ? "mac" : "linux";
  const tiers = cloudTiers(cloudCatalogOf(all.account));
  const tier = os === "mac" ? null : (cloudTierOfMachine(box, tiers)?.id ?? null);
  const shape: CloudComputerShape | null = os === "mac" || !box.resources
    ? null
    : { type: box.type === "vm" ? "vm" : "default", cpu: box.resources.cpu, memoryGb: box.resources.memoryGb };
  return {
    instanceId: box.instanceId,
    machineKey: box.machineKey,
    name: box.name?.trim() || (os === "mac" ? CLOUD_MAC_NAME : BRAND.CLOUD_NAME),
    os,
    size: tier,
    ...(shape ? { shape } : {}),
    state: box.state,
    status: box.status,
    projectOrigin: box.runnerProjectOrigin ?? null,
  };
}

/**
 * Why a chat's Linux runner can't stand in for the size asked for, or null
 * when it can: the size is a minimum, by kind, CPU and memory. A runner whose
 * shape isn't known is the server's to refuse.
 */
function runnerTooSmall(runner: CloudRunnerSummary, wanted: CloudTierId | null): string | null {
  // A tier's shape is the same for every account, so the catalog this app was built with has it.
  const wants = wanted ? cloudTier(cloudCatalogOf(null), wanted) : null;
  if (!wants || !runner.shape || cloudShapeHolds(runner.shape, wants)) return null;
  const { type, cpu, memoryGb } = runner.shape;
  const name = runner.size ?? `${type === "vm" ? "full" : "standard"} ${cpu} CPU, ${memoryGb} GB`;
  const kindOnly = cloudShapeLacksKind(runner.shape, wants);
  const why = kindOnly ? `which isn't a full computer like ${wanted}` : `which is smaller than ${wanted}`;
  // No resize changes a kind.
  return `This chat already has a ${name} ${BRAND.CLOUD_NAME} runner, ${why}. ${kindOnly ? "Delete it" : "Resize it in the chat header or delete it"} (\`${BRAND.CLI} cloud runner delete\`) before starting a ${wanted} runner.`;
}

/** A Linux shape's rate, in thousandths of a credit an hour; null when the catalog lacks it. */
const rateOfShape = (shape: CloudComputerShape, catalog: CloudCatalog): number | null =>
  catalog.sizes.find((size) => size.type === shape.type && size.cpu === shape.cpu && size.memoryGb === shape.memoryGb)?.multiplierMilli ?? null;

/**
 * The kind of device work the runner is for, when the command said it. A
 * Linux size that costs more than the one Android's card names is more than
 * the person agreed to there, so it asks on its own card; so does one whose
 * rate the catalog lacks. No shape at all (a server that doesn't say, a tier
 * the catalog lacks) names nothing to compare, and asks nothing more.
 */
function deviceWorkOf(args: Record<string, unknown>, os: CloudComputerOs, shape: CloudComputerShape | null, catalog: CloudCatalog): CloudDeviceWork | null {
  const kind = text(args, "deviceKind");
  if (!isDevicePickKind(kind) || (kind === "android") !== (os === "linux")) return null;
  const agreed = cloudTier(catalog, ANDROID_CLOUD_SIZE)?.multiplierMilli ?? null;
  const rate = shape ? rateOfShape(shape, catalog) : null;
  return {
    kind,
    place: os === "mac" ? DEVICE_PLACE_CLOUD_MAC : DEVICE_PLACE_CLOUD_LINUX,
    why: text(args, "why"),
    ...(os === "linux" && shape && agreed != null && (rate == null || rate > agreed) ? { asksItself: true } : {}),
  };
}

function runnerStatePriority(state: CloudMachine["state"]): number {
  if (state === "running") return 0;
  if (state === "starting") return 1;
  return 2;
}

function isLiveRunnerBox(box: CloudMachine): boolean {
  return box.state !== "error"
    && box.state !== "deleting"
    && box.status !== "failed"
    && box.status !== "error"
    && box.status !== "deleting"
    && box.status !== "deleted";
}

function normalizeOrigin(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const ssh = /^git@github\.com:([^/\s]+\/[^/\s]+?)(?:\.git)?$/i.exec(trimmed);
  if (ssh) return `github.com/${ssh[1]}`;
  const https = /^https?:\/\/github\.com\/([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (https) return `github.com/${https[1]}`;
  if (/^github\.com\/[^/\s]+\/[^/\s]+$/i.test(trimmed)) return trimmed.replace(/\.git$/i, "");
  return null;
}

export function buildCloudRunnerActions(deps: CloudRunnerActionDeps) {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? (() => Date.now());
  const logger = deps.logger ?? {};
  const isOnCloud = deps.isOnCloudComputer ?? (() => Boolean(process.env.ADE_CLOUD_INSTANCE_ID?.trim()));
  const decline = deps.declineError ?? ((message: string) => new AdeExpectedError(message, "user"));

  const inFlightMap = (): { map: Map<string, InFlightRunnerPromise>; prefix: string } => {
    const scope = deps.accountScope?.()?.trim();
    if (scope) return { map: sharedInFlightByAccount, prefix: `${scope}\u0000` };
    let local = fallbackInFlightByMachines.get(deps.machines);
    if (!local) {
      local = new Map();
      fallbackInFlightByMachines.set(deps.machines, local);
    }
    return { map: local, prefix: "" };
  };

  const assertNotPlanMode = async (approval: CloudApproval, title: string): Promise<void> => {
    if (approval.by !== "agent" || approval.viaAdeMcp || !approval.chatSessionId || !deps.permissionLevel) return;
    if ((await deps.permissionLevel(approval.chatSessionId)) === "plan") {
      deps.notice?.(approval.chatSessionId, `${BRAND.NAME} said no to "${title}" for this chat: plan mode changes nothing.`);
      throw decline(`${title}: declined, because this chat is in plan mode.`);
    }
  };

  const waitForMachineKey = async (
    instanceId: string,
    deadlineMs: number,
  ): Promise<{ box: CloudMachine; all: CloudMachinesResult }> => {
    while (true) {
      const all = await deps.readMachines();
      const box = all.machines.find((candidate) => candidate.instanceId === instanceId) ?? null;
      if (box && box.state === "running" && box.machineKey) return { box, all };
      if (box && (box.state === "error" || box.state === "deleting" || box.status === "deleted" || box.status === "failed")) {
        throw new Error(box.failure || `${BRAND.CLOUD_NAME} runner stopped before it became ready.`);
      }
      if (now() >= deadlineMs) {
        throw new Error(`Timed out waiting for the ${BRAND.CLOUD_NAME} runner to connect. ${WOKEN_MACHINE_STILL_STARTING}`);
      }
      await sleep(POLL_MS);
    }
  };

  const ensureOnce = async (
    args: Record<string, unknown>,
    approval: CloudApproval,
    chatSessionId: string,
    os: CloudComputerOs,
    requestedSize: CloudTierId | null,
  ): Promise<CloudRunnerSummary & { created: boolean; woke: boolean }> => {
    // 1. Check if this chat already owns a live runner computer for this OS (preferring running).
    const before = await deps.readMachines();
    const candidates = before.machines
      .filter((box) => box.runnerChatId === chatSessionId && isLiveRunnerBox(box))
      .map((box) => ({ box, summary: summarizeRunner(box, before) }))
      .filter(({ summary }) => summary.os === os)
      .sort((a, b) => runnerStatePriority(a.box.state) - runnerStatePriority(b.box.state));
    const existing = candidates[0] ?? null;
    const catalogBefore = cloudCatalogOf(before.account);

    if (existing) {
      // One Linux runner per chat; treat requested size as a minimum so
      // app-control followed by android never silently boots a second billed VM.
      const tooSmall = runnerTooSmall(existing.summary, requestedSize);
      if (tooSmall) throw new AdeExpectedError(tooSmall, "user");
      if (existing.box.state === "running" && existing.box.machineKey) {
        await assertNotPlanMode(approval, `Use ${existing.summary.name} runner`);
        const deviceWork = deviceWorkOf(args, os, existing.summary.shape ?? null, catalogBefore);
        if (deviceWork) {
          // Started for something else: where this kind of work runs is still the person's pick.
          await deps.approve(approval, {
            action: "spend",
            title: `Use this chat's ${existing.summary.name} runner`,
            question: `Use this chat's ${existing.summary.name} runner?`,
            body: `${BRAND.NAME} uses the ${existing.summary.name} runner this chat already runs.`,
            confirm: "Use it",
            running: true,
            deviceWork,
            laneStart: {
              os,
              projectOrigin: normalizeOrigin(text(args, "projectOrigin") ?? existing.summary.projectOrigin ?? deps.projectOriginUrl?.() ?? null),
              specsLine: "",
            },
          });
        }
        return { ...existing.summary, created: false, woke: false };
      }

      // Waking an asleep/stopped runner spends credits: gate through `approve` like `cloud.wake`.
      await deps.outsideAgentCheck(approval, before.account);
      const box = existing.box;
      const isMac = isCloudMacMachine(box) || os === "mac";
      const catalog = catalogBefore;
      const words = cloudUnitWords(before.account);
      const kind = cloudMachineKindOf(box.type);
      const free = !isMac && (box.shapeId ? cloudHoursRate(kind, box.shapeId, catalog) === 0 : box.hoursRate === 0);
      if (approval.by === "agent" && !free && cloudOutOfHours(before.account)) {
        throw new AdeExpectedError(CLOUD_OUT_OF_HOURS_MESSAGE, "user");
      }
      const offer = isMac ? cloudMacOfferOf(before.account) : null;
      const macRate = offer
        ? cloudMacRateText(offer, words, cloudAdsViewOf(before.account))
        : "5 credits a minute · 4 with ads";
      const specsLine = isMac
        ? offer
          ? `${offer.cpu} CPU, ${offer.memoryGb} GB, ${offer.driveGb} GB drive · ${macRate}`
          : `${CLOUD_MAC_NAME} · ${macRate}`
        : [
            describeCloudMachineSize(box, catalog),
            box.shapeId
              ? describeCloudHoursUse(kind, box.shapeId, catalog, words)
              : box.hoursRate != null
                ? `Uses ${formatCloudHoursRate(box.hoursRate, words)} while awake.`
                : "",
          ].filter(Boolean).join(". ");
      const projectOrigin = normalizeOrigin(text(args, "projectOrigin") ?? existing.summary.projectOrigin ?? deps.projectOriginUrl?.() ?? null);
      await deps.approve(approval, {
        action: "spend",
        title: isMac ? `Wake this chat's ${CLOUD_MAC_NAME} runner` : `Wake this chat's ${BRAND.CLOUD_NAME} runner`,
        question: isMac ? `Wake this chat's ${CLOUD_MAC_NAME} runner?` : `Wake this chat's ${BRAND.CLOUD_NAME} runner?`,
        body: isMac
          ? `${BRAND.NAME} wakes this chat's ${CLOUD_MAC_NAME} runner. It uses ${macRate} while it runs.`
          : `${BRAND.NAME} wakes this chat's ${BRAND.CLOUD_NAME} runner (${specsLine || `${BRAND.CLOUD_NAME} computer`}).`,
        confirm: isMac ? "Wake the Mac" : "Wake it",
        ...(isMac ? { macStart: true } : {}),
        ...(free ? { usesHours: false as const } : {}),
        personPlace: RUNNER_PERSON_PLACE,
        deviceWork: deviceWorkOf(args, os, existing.summary.shape ?? null, catalogBefore),
        laneStart: {
          os: isMac ? "mac" : "linux",
          projectOrigin,
          specsLine,
          detailLine: null,
          macOffered: Boolean(cloudMacOfferOf(before.account)),
        },
      });
      const viaAdeMcp = approval.by === "agent" && approval.viaAdeMcp === true;
      const wakeResult = await deps.machines.run({
        action: "wake",
        instanceId: box.instanceId,
        ...(viaAdeMcp ? { origin: "mcp" as const } : {}),
      });
      if (!wakeResult.ok) throw new Error(wakeResult.message);
      const ready = await waitForMachineKey(box.instanceId, now() + wokenMachineConnectWaitMs(isMac));
      return { ...summarizeRunner(ready.box, ready.all), created: false, woke: true };
    }

    // 2. Boot a new borrowed runner via POST /cloud/launches (kind: "runner").
    const api = deps.api();
    if (!api) {
      throw new AdeExpectedError(`Sign in to ${BRAND.NAME} with ${BRAND.CLOUD_NAME} access to start a runner.`, "user");
    }
    const effectiveSize: CloudTierId | undefined = os === "linux"
      ? (requestedSize ?? deps.readDefaultTier() ?? "small")
      : undefined;
    const projectOrigin = normalizeOrigin(text(args, "projectOrigin") ?? deps.projectOriginUrl?.() ?? null);
    const name = text(args, "name") ?? (os === "mac" ? CLOUD_MAC_NAME : BRAND.CLOUD_NAME);
    const launchId = randomUUID();

    // Precheck hours, plan computer limit, and outside-agent rules before any card.
    const account = await deps.newComputerCheck(effectiveSize ?? null, os === "mac" ? "mac" : null);
    await deps.outsideAgentCheck(approval, account);

    let yes: Awaited<ReturnType<CloudRunnerApproveFn>>;
    if (os === "mac") {
      const offer = cloudMacOfferOf(account);
      if (!offer) {
        throw new AdeExpectedError(`${BRAND.CLOUD_NAME} doesn't offer a Mac on this account. Start the runner on Linux.`, "user");
      }
      const macRate = cloudMacRateText(offer, cloudUnitWords(account), cloudAdsViewOf(account));
      const macSpecsLine = `${offer.cpu} CPU, ${offer.memoryGb} GB, ${offer.driveGb} GB drive · ${macRate}`;
      yes = await deps.approve(approval, {
        action: "spend",
        title: `Start a ${CLOUD_MAC_NAME} runner for this chat`,
        question: `Start a ${CLOUD_MAC_NAME} runner for this chat?`,
        body: `${BRAND.NAME} starts a private ${CLOUD_MAC_NAME} (${offer.cpu} CPU, ${offer.memoryGb} GB, ${offer.driveGb} GB drive) for this chat to run tools on while the agent stays local. It uses ${macRate} while it runs.${offer.keeps ? ` ${offer.keeps}` : ""}`,
        confirm: "Start the Mac",
        newMachine: true,
        macStart: true,
        launchId,
        personPlace: RUNNER_PERSON_PLACE,
        deviceWork: deviceWorkOf(args, os, null, cloudCatalogOf(account)),
        laneStart: {
          os: "mac",
          projectOrigin,
          specsLine: macSpecsLine,
          detailLine: offer.keeps || null,
          macOffered: true,
        },
      });
    } else {
      const catalog = cloudCatalogOf(account);
      const tier = cloudTier(catalog, effectiveSize!);
      if (!tier) {
        throw new AdeExpectedError(`${BRAND.CLOUD_NAME} doesn't offer that size right now. Pick another one.`, "user");
      }
      const kind: CloudMachineKind = tier.type === "vm" ? "vm" : "box";
      const shape = cloudShapeFor({ cpu: tier.cpu, memoryGb: tier.memoryGb });
      const words = cloudUnitWords(account);
      const linuxSpecsLine = `${tier.label} computer (${tier.cpu} CPU, ${tier.memoryGb} GB).${shape ? ` ${describeCloudHoursUse(kind, shape.id, catalog, words)}` : ""}`;
      yes = await deps.approve(approval, {
        action: "spend",
        title: `Start a ${BRAND.CLOUD_NAME} runner for this chat`,
        question: `Start a ${tier.label} ${BRAND.CLOUD_NAME} runner for this chat?`,
        body: `${BRAND.NAME} starts a private ${tier.label} computer (${tier.cpu} CPU, ${tier.memoryGb} GB) for this chat to run tools on while the agent stays local.${shape ? ` ${describeCloudHoursUse(kind, shape.id, catalog, words)}` : ""}`,
        confirm: "Start it",
        newMachine: true,
        launchId,
        personPlace: RUNNER_PERSON_PLACE,
        deviceWork: deviceWorkOf(args, os, tier, catalog),
        laneStart: {
          os: "linux",
          projectOrigin,
          specsLine: linuxSpecsLine,
          detailLine: null,
          macOffered: Boolean(cloudMacOfferOf(account)),
        },
        ...(tier.multiplierMilli === 0 ? { usesHours: false as const } : {}),
      });
    }

    const existedBefore = new Set(before.machines.map((machine) => machine.instanceId));
    const payload: CloudRunnerLaunchRequest = {
      launchId,
      kind: "runner",
      chatSessionId,
      os,
      ...(effectiveSize ? { sizeId: effectiveSize } : {}),
      ...(projectOrigin ? { projectOrigin } : {}),
      name,
      madeBy: yes.maker
        ? { kind: "agent", agent: yes.maker, chatSessionId: approval.by === "agent" ? approval.chatSessionId : null }
        : { kind: "person" },
    };
    logger.info?.("cloud.runner_launch_start", { launchId, chatSessionId, os, sizeId: effectiveSize ?? null, hasOrigin: Boolean(projectOrigin) });
    let recordNow: CloudLaunchRecord = await api.startLaunch(payload);
    const deadline = now() + (os === "mac" ? MAC_READY_TIMEOUT_MS : LINUX_READY_TIMEOUT_MS);

    while (recordNow.state !== "done") {
      if (recordNow.state === "failed" || recordNow.state === "cancelled") {
        throw new Error(recordNow.error || `${BRAND.CLOUD_NAME} runner failed to start.`);
      }
      if (recordNow.state === "needs_approval" && recordNow.approval?.url) {
        throw new AdeExpectedError(
          `${BRAND.CLOUD_NAME} needs approval to finish starting this runner: open ${recordNow.approval.url} (code ${recordNow.approval.userCode}).`,
          "user",
        );
      }
      if (now() >= deadline) {
        if (recordNow.launchId === launchId && typeof api.cancelLaunch === "function") {
          let cancelled = false;
          let keptComputerId: string | null = null;
          try {
            const cancelResult = await api.cancelLaunch(recordNow.launchId);
            cancelled = true;
            keptComputerId = cancelResult?.keptComputerId ?? null;
          } catch (error: unknown) {
            logger.warn?.("cloud.runner_launch_timeout_cancel_failed", {
              launchId: recordNow.launchId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          const note = keptComputerId
            ? `cancelled the launch, but kept computer ${keptComputerId} because it was already in use — stop or delete it in Settings › ${BRAND.CLOUD_NAME}`
            : cancelled
              ? "cancelled the unfinished launch so it won't bill"
              : `couldn't cancel it automatically — check Settings › ${BRAND.CLOUD_NAME}`;
          throw new AdeExpectedError(
            os === "mac"
              ? `Timed out waiting for a free ${CLOUD_MAC_NAME} runner (${note}). Try again in a moment.`
              : `Timed out waiting for the ${BRAND.CLOUD_NAME} runner to finish starting (${note}). Try again in a moment.`,
            "user",
          );
        }
        throw new Error(`Timed out waiting for the ${BRAND.CLOUD_NAME} runner to finish starting. ${WOKEN_MACHINE_STILL_STARTING}`);
      }
      await sleep(POLL_MS);
      recordNow = await api.launchStatus(recordNow.launchId);
    }
    if (!recordNow.instanceId) {
      throw new Error(`${BRAND.CLOUD_NAME} runner finished without an instance id.`);
    }
    const created = !existedBefore.has(recordNow.instanceId) && recordNow.launchId === launchId;
    const ready = await waitForMachineKey(
      recordNow.instanceId,
      Math.max(deadline, now() + wokenMachineConnectWaitMs(os === "mac")),
    );
    const summary = summarizeRunner(ready.box, ready.all);
    const tooSmall = runnerTooSmall(summary, requestedSize);
    if (tooSmall) throw new AdeExpectedError(tooSmall, "user");
    logger.info?.("cloud.runner_launch_ready", { launchId: recordNow.launchId, instanceId: ready.box.instanceId, machineKey: ready.box.machineKey, created });
    return { ...summary, created, woke: false };
  };

  const actions = {
    /** Read-only: lists this chat's borrowed DAEX Cloud runners without waking anything. */
    async runner_status(rawArgs?: unknown) {
      const args = record(rawArgs);
      const chatSessionId = resolveChatSessionId(args);
      const all = await deps.readMachines();
      const runners = all.machines
        .filter((box) => box.runnerChatId === chatSessionId)
        .map((box) => summarizeRunner(box, all));
      return { chatSessionId, runners };
    },

    /**
     * Ensures a live, connected borrowed DAEX Cloud runner for this chat:
     * reuses and wakes an existing matching runner if present, otherwise boots
     * a new `kind: "runner"` launch (Linux in any tier or Mac) with warm
     * per-repo snapshot cloning when available.
     */
    async runner_ensure(rawArgs?: unknown) {
      if (isOnCloud()) {
        throw new AdeExpectedError(
          `This chat already runs on ${BRAND.CLOUD_NAME}. Run tools directly here instead of starting a second cloud runner.`,
          "user",
        );
      }
      const args = record(rawArgs);
      const approval = readApproval(args);
      const chatSessionId = resolveChatSessionId(args);
      const rawOs = text(args, "os")?.toLowerCase() ?? "linux";
      if (rawOs !== "linux" && rawOs !== "mac") {
        throw new AdeExpectedError("Pick --os linux or --os mac.", "user");
      }
      const os: CloudComputerOs = rawOs;
      const rawSize = text(args, "size")?.toLowerCase().replace(/[\s-]+/g, "")
        ?? text(args, "sizeId")?.toLowerCase().replace(/[\s-]+/g, "")
        ?? null;
      let requestedSize: CloudTierId | null = null;
      if (rawSize && rawSize !== "auto") {
        if (os === "mac") {
          throw new AdeExpectedError(`A ${CLOUD_MAC_NAME} has one size: leave out --size.`, "user");
        }
        if (!isCloudTierId(rawSize)) {
          throw new AdeExpectedError(`Pick a size: ${CLOUD_TIER_IDS.join(", ")}.`, "user");
        }
        requestedSize = rawSize;
      }

      await assertNotPlanMode(approval, `Start a ${BRAND.CLOUD_NAME} runner for this chat`);
      const { map: inFlightEnsure, prefix } = inFlightMap();
      const key = `${prefix}${chatSessionId}\u0000${os}`;
      const existingFlight = inFlightEnsure.get(key);
      if (existingFlight) {
        const result = await existingFlight;
        // The start in flight may have been for a smaller size.
        const tooSmall = runnerTooSmall(result, requestedSize);
        if (tooSmall) throw new AdeExpectedError(tooSmall, "user");
        return result;
      }
      const run = ensureOnce(args, approval, chatSessionId, os, requestedSize)
        .finally(() => {
          if (inFlightEnsure.get(key) === run) inFlightEnsure.delete(key);
        });
      inFlightEnsure.set(key, run);
      return await run;
    },

    /** Sleeps/stops (or deletes when `delete: true`) this chat's borrowed runner(s). */
    async runner_stop(rawArgs?: unknown) {
      const args = record(rawArgs);
      const approval = readApproval(args);
      const chatSessionId = resolveChatSessionId(args);
      const wantDelete = args.delete === true;
      const onlyInstanceId = text(args, "instanceId");
      await assertNotPlanMode(approval, wantDelete ? `Delete this chat's ${BRAND.CLOUD_NAME} runner` : `Stop this chat's ${BRAND.CLOUD_NAME} runner`);
      const all = await deps.readMachines();
      const targets = all.machines.filter((box) =>
        box.runnerChatId === chatSessionId && (!onlyInstanceId || box.instanceId === onlyInstanceId),
      );
      if (!targets.length) {
        return {
          chatSessionId,
          stopped: [] as string[],
          results: [] as CloudRunnerStopItem[],
          deleted: false,
          message: `This chat has no active ${BRAND.CLOUD_NAME} runner.`,
        };
      }
      if (wantDelete) {
        const countWord = targets.length === 1
          ? `this chat's ${BRAND.CLOUD_NAME} runner`
          : `this chat's ${targets.length} ${BRAND.CLOUD_NAME} runners`;
        await deps.approve(approval, {
          action: "delete",
          title: `Delete ${countWord}`,
          question: `Delete ${countWord}?`,
          body: `${BRAND.NAME} stops and permanently deletes ${countWord} on ${BRAND.CLOUD_NAME}. Everything stored only on the runner's disk is gone; your local chat and code on this machine stay untouched.`,
          confirm: "Delete runner",
          madeByThisChat: approval.by === "agent" && approval.chatSessionId === chatSessionId,
          personPlace: RUNNER_PERSON_PLACE,
        });
      }
      const results: CloudRunnerStopItem[] = [];
      const stopped: string[] = [];
      const failed: Array<{ instanceId: string; error: string }> = [];
      for (const box of targets) {
        try {
          const result = wantDelete
            ? await deps.machines.run({
                action: "delete",
                instanceId: box.instanceId,
                machineKey: box.machineKey,
                who: approval.by === "agent" && approval.chatSessionId ? `chat ${approval.chatSessionId}` : null,
              })
            : await deps.machines.run({ action: "sleep", instanceId: box.instanceId });
          if (result.ok) {
            stopped.push(box.instanceId);
            results.push({ instanceId: box.instanceId, ok: true, action: wantDelete ? "delete" : "sleep" });
          } else {
            failed.push({ instanceId: box.instanceId, error: result.message });
            results.push({ instanceId: box.instanceId, ok: false, action: wantDelete ? "delete" : "sleep", error: result.message });
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          failed.push({ instanceId: box.instanceId, error: message });
          results.push({ instanceId: box.instanceId, ok: false, action: wantDelete ? "delete" : "sleep", error: message });
        }
      }
      if (!stopped.length && failed.length) {
        throw new Error(failed.map((entry) => entry.error).join("; "));
      }
      const verb = wantDelete ? "Deleted" : "Stopped";
      const summary = `${verb} ${stopped.length} ${BRAND.CLOUD_NAME} runner${stopped.length === 1 ? "" : "s"}.`
        + (failed.length ? ` Failed for ${failed.length}: ${failed.map((entry) => `${entry.instanceId} (${entry.error})`).join(", ")}.` : "");
      return {
        chatSessionId,
        stopped,
        results,
        deleted: wantDelete && stopped.length > 0,
        ...(failed.length ? { failed } : {}),
        message: summary,
      };
    },
  };

  return { actions };
}
