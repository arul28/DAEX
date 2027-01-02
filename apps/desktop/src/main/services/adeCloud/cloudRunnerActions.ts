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
  cloudOutOfHours,
  type CloudAccountState,
  type CloudAgentMaker,
  type CloudMachine,
  type CloudMachinesResult,
} from "../../../shared/adeCloud";
import { CloudApiError, type CloudApiClient } from "../../../shared/cloudApiClient";
import { parseCodeHostRemote } from "../../../shared/codeHost";
import { CLOUD_MAC_NAME, cloudMacOfferOf, isCloudMacMachine } from "../../../shared/cloudMac";
import { borrowedComputerNoun } from "../../../shared/cloudRunnerDeleteWords";
import { CLOUD_TIER_IDS, cloudAllSizes, cloudOfferedSize, cloudRunnerSizeId, cloudShapeOfSizeId, cloudSizeFields, cloudTier, cloudTierOfMachine, isCloudTierId, type CloudSizeId } from "../../../shared/cloudTiers";
import { WOKEN_MACHINE_STILL_STARTING, wokenMachineConnectWaitMs } from "../../../shared/wokenMachine";
import { BRAND } from "../../../shared/brand";
import { DEVICE_PLACE_CLOUD_LINUX, DEVICE_PLACE_CLOUD_MAC, isDevicePickKind } from "../../../shared/devicePicks";
import { AdeExpectedError } from "../../../shared/expectedError";
import type { PermissionLevel } from "../../../shared/permissionLadder";
import type { CloudApproval, CloudDeviceWork } from "./cloudAgentActions";
import { readApproval, record, text } from "./cloudActionArgs";
import type { CloudLogger } from "./cloudProvider";
import type { createCloudMachines } from "./cloudMachines";
import { cancelPendingWakes, hasPendingWake, trackPendingWake } from "./cloudPendingWakes";
import { adeCloudComputerOs, cloudRunnerSameOsRefusal } from "./cloudComputerRules";
import { releaseCloudTagGrant } from "./cloudRunnerMentionApproval";
import { deleteRunnerCard, startLinuxRunnerCard, startMacRunnerCard, wakeRunnerCard, type CloudRunnerCard } from "./cloudRunnerCards";
import { resolveCloudRunnerOwner, runnerFlightOwnerKey, runnerFactsMatchOwner, runnerOwnedBy, type CloudRunnerLaneResolver, type CloudRunnerOwner } from "./cloudRunnerOwner";
import { ANDROID_CLOUD_SIZE } from "../devicePicks/devicePlaces";

const LINUX_READY_TIMEOUT_MS = 3 * 60_000;
// Fits inside `CLOUD_RUNNER_ENSURE_TIMEOUT_MS` (30 min: 5m approval + 6m startLaunch POST + 12m Mac launch poll + 6m connect + 1m headroom);
// if a queued Mac launch still hasn't finished by deadline, we cancel it on the server so
// it doesn't finish later and bill unattached.
const MAC_READY_TIMEOUT_MS = 12 * 60_000;
const POLL_MS = 2_000;

type InFlightRunnerPromise = Promise<CloudRunnerSummary & { created: boolean; woke: boolean }>;
type RunnerAttempt = {
  scope: string | object;
  instanceId?: string | null; // undefined until the list resolves, null for a new runner
  stoppedInstances: Set<string>;
  superseded: Set<string>;
  stopped?: boolean;
  sent?: boolean;
  settled?: boolean;
};
type RunnerFlights = Map<string, { attempt: RunnerAttempt; run: InFlightRunnerPromise }>;

function wasStopped(attempt: RunnerAttempt): boolean {
  return attempt.stopped === true || (attempt.instanceId != null && attempt.stoppedInstances.has(attempt.instanceId));
}

// Shared across `buildCloudRunnerActions` calls (the RPC server rebuilds cloud action
// bundles per call), keyed by account scope + chat + OS so parallel tool commands never
// race to open duplicate approval cards. Callers without `accountScope` fall back to a
// WeakMap scoped to their `machines` handle so isolated unit tests don't collide.
const sharedInFlightByAccount: RunnerFlights = new Map();
// Rebuilt action bundles share the same brain. Refresh well before the server's
// 12-hour expiry, without adding a round trip to every warm command.
const membershipRefresh = new Map<string, { until: number; pending: Promise<void> }>();
const fallbackInFlightByMachines = new WeakMap<object, RunnerFlights>();
// A caller can still be checking permission after the shared flight leaves the map.
const joining = new Set<{ map: RunnerFlights; key: string; attempt: RunnerAttempt }>();

export type CloudRunnerApproveFn = (approval: CloudApproval, card: CloudRunnerCard, stillWanted?: () => void) => Promise<{
  maker: CloudAgentMaker | null;
  choice: "confirm" | "alternative";
  /** The person picked another size on the card. */
  size?: CloudSizeId | null;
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
  readDefaultTier: () => CloudSizeId | null;
  permissionLevel?: (chatSessionId: string) => PermissionLevel | null | Promise<PermissionLevel | null>;
  notice?: (chatSessionId: string, message: string) => void;
  declineError?: (message: string) => Error;
  projectOriginUrl?: (() => string | null) | null;
  /** True when the owning chat has been deleted while a runner launch/wake is in flight. */
  chatEnded?: ((chatSessionId: string) => boolean) | null;
  /**
   * Trusted host resolver from a requesting chat to its actual lane; null for
   * a confirmed personal/non-lane chat, throws when unknown. Absent keeps the
   * legacy per-chat owner.
   */
  resolveRunnerLaneId?: CloudRunnerLaneResolver | null;
  runnerSetupKey?: (laneId: string) => string;
  registerRunnerMembership?: (chatId: string, laneId: string) => Promise<void>;
  /**
   * Reuses the existing `cloud.tier_request` approval flow when an owned runner
   * is too small for the requested kind/size. The request is person-gated; the
   * agent never changes the computer itself.
   */
  requestSizeChange?: ((input: CloudRunnerSizeChangeRequest) => Promise<CloudRunnerSizeChangeResult>) | null;
  logger?: CloudLogger;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

export type CloudRunnerSizeChangeRequest = {
  approval: CloudApproval;
  machine: string;
  size: CloudSizeId;
  reason: string;
};

export type CloudRunnerSizeChangeResult = {
  requested?: boolean;
  requestId?: string;
  message?: string;
} | void;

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
  const size = os === "mac" ? null : cloudTierOfMachine(box, cloudAllSizes(cloudCatalogOf(all.account)))?.id;
  const shape: CloudComputerShape | null = os === "mac" || !box.resources
    ? null
    : { type: box.type === "vm" ? "vm" : "default", cpu: box.resources.cpu, memoryGb: box.resources.memoryGb };
  return {
    instanceId: box.instanceId,
    machineKey: box.machineKey,
    name: box.name?.trim() || (os === "mac" ? CLOUD_MAC_NAME : BRAND.CLOUD_NAME),
    os,
    size: isCloudTierId(size) ? size : null,
    ...(shape ? { shape } : {}),
    state: box.state,
    status: box.status,
    projectOrigin: box.runnerProjectOrigin ?? null,
  };
}

type RunnerSizeShortfall = {
  wanted: CloudSizeId;
  /** How the existing runner is described in a refusal ("standard 4 CPU, 32 GB"). */
  name: string;
  why: string;
};

/**
 * Why an owned Linux runner can't stand in for the size asked for, or null
 * when it can: the size is a minimum, by kind, CPU and memory. A runner whose
 * shape isn't known is the server's to refuse.
 */
function runnerTooSmall(runner: CloudRunnerSummary, wanted: CloudSizeId | null): RunnerSizeShortfall | null {
  // A size's id says its shape, so this needs no account.
  const wants = wanted ? cloudShapeOfSizeId(wanted) : null;
  if (!wanted || !wants || !runner.shape || cloudShapeHolds(runner.shape, wants)) return null;
  const { type, cpu, memoryGb } = runner.shape;
  const name = runner.size ?? `${type === "vm" ? "full" : "standard"} ${cpu} CPU, ${memoryGb} GB`;
  const kindOnly = cloudShapeLacksKind(runner.shape, wants);
  return {
    wanted,
    name,
    why: kindOnly ? `which isn't a full computer like ${wanted}` : `which is smaller than ${wanted}`,
  };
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

function checkRunnerAvailable(box: CloudMachine): void {
  if (box.runnerBusy) throw new AdeExpectedError("This runner is changing size. Try again when it finishes.", "user");
}

function isLiveRunnerBox(box: CloudMachine): boolean {
  return box.state !== "error"
    && box.state !== "deleting"
    && box.status !== "failed"
    && box.status !== "error"
    && box.status !== "deleting"
    && box.status !== "deleted";
}

/** A GitHub or DAEX-hosted repository as `host/path`, which is all a runner can clone; null for any other remote. */
function normalizeOrigin(raw: string | null | undefined): string | null {
  const ref = parseCodeHostRemote(raw);
  return ref?.kind === "github" || ref?.kind === "daex" ? ref.repoKey.slice("repo:".length) : null;
}

export function buildCloudRunnerActions(deps: CloudRunnerActionDeps) {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? (() => Date.now());
  const logger = deps.logger ?? {};
  const isChatEnded = (chatSessionId: string): boolean => {
    if (!deps.chatEnded) return false;
    try {
      return deps.chatEnded(chatSessionId) === true;
    } catch (error) {
      logger.warn?.("cloud.runner_chat_ended_check_failed", {
        chatSessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  };
  const chatEndedError = () => new AdeExpectedError(
    `This chat ended while its ${BRAND.CLOUD_NAME} runner was starting, so the runner was stopped.`,
    "user",
  );
  const decline = deps.declineError ?? ((message: string) => new AdeExpectedError(message, "user"));
  const stoppedError = () => new AdeExpectedError(`Stopped waiting for the borrowed ${BRAND.CLOUD_NAME} runner.`, "user");

  const resolveRunnerOwner = (chatSessionId: string): Promise<CloudRunnerOwner> =>
    resolveCloudRunnerOwner(chatSessionId, deps.resolveRunnerLaneId, (error) => {
      logger.warn?.("cloud.runner_lane_resolve_failed", {
        chatSessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    });

  /**
   * A too-small existing runner is never deleted or resized here. Ask through
   * the existing `cloud.tier_request` approval flow (which reuses an open card
   * or an already-given answer), and leave the person-only move gate intact:
   * the agent's call fails with the request's answer, never changes the size.
   */
  const failRunnerTooSmall = async (
    owner: CloudRunnerOwner,
    approval: CloudApproval,
    instanceId: string,
    shortfall: RunnerSizeShortfall,
    args: Record<string, unknown>,
    checkStart?: () => void,
  ): Promise<never> => {
    checkStart?.();
    const subject = owner.laneId ? "This lane" : "This chat";
    const base = `${subject} already has a ${shortfall.name} ${BRAND.CLOUD_NAME} runner, ${shortfall.why}.`;
    const askedReason = text(args, "reason") ?? text(args, "why") ?? `The work needs a ${shortfall.wanted} runner.`;
    const reason = owner.laneId
      ? `${askedReason} This lane shares the runner with every chat and agent in the lane.`
      : askedReason;
    if (deps.requestSizeChange && approval.by === "agent" && approval.chatSessionId) {
      let result: CloudRunnerSizeChangeResult;
      try {
        result = await deps.requestSizeChange({ approval, machine: instanceId, size: shortfall.wanted, reason });
      } catch (error) {
        logger.warn?.("cloud.runner_size_change_request_failed", {
          instanceId,
          wanted: shortfall.wanted,
          error: error instanceof Error ? error.message : String(error),
        });
        if (error instanceof AdeExpectedError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new AdeExpectedError(`${base} ${message}`, "user", { cause: error });
      }
      checkStart?.();
      const detail = result && typeof result === "object" && typeof result.message === "string" && result.message.trim()
        ? ` ${result.message.trim()}`
        : "";
      throw new AdeExpectedError(`${base}${detail} It must be changed before starting a ${shortfall.wanted} runner.`, "user");
    }
    const fallback = approval.by !== "person" && approval.chatSessionId
      ? `Ask the person with \`${BRAND.CLI} cloud resize --request --size ${shortfall.wanted} --reason "<why>"\``
      : `Change it in Settings › ${BRAND.CLOUD_NAME}`;
    throw new AdeExpectedError(`${base} ${fallback} before starting a ${shortfall.wanted} runner.`, "user");
  };

  const inFlightMap = () => {
    const scope = deps.accountScope?.()?.trim();
    if (scope) return { map: sharedInFlightByAccount, prefix: `${scope}\u0000`, scope };
    let local = fallbackInFlightByMachines.get(deps.machines);
    if (!local) {
      local = new Map();
      fallbackInFlightByMachines.set(deps.machines, local);
    }
    return { map: local, prefix: "", scope: deps.machines.run };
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
    checkStart: () => void,
  ): Promise<{ box: CloudMachine; all: CloudMachinesResult }> => {
    while (true) {
      checkStart();
      const all = await deps.readMachines();
      checkStart();
      const box = all.machines.find((candidate) => candidate.instanceId === instanceId) ?? null;
      if (box) checkRunnerAvailable(box);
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

  const registerOwner = async (owner: CloudRunnerOwner): Promise<void> => {
    const { laneId, chatSessionId } = owner;
    const account = deps.accountScope?.();
    const register = deps.registerRunnerMembership;
    if (!account || !laneId || !register || adeCloudComputerOs() !== null) return;
    const key = JSON.stringify([account, chatSessionId, laneId]);
    const cached = membershipRefresh.get(key);
    if (cached && cached.until > now()) return cached.pending;
    if (membershipRefresh.size >= 1024) {
      const oldest = membershipRefresh.keys().next().value;
      if (oldest) membershipRefresh.delete(oldest);
    }
    const pending = register(chatSessionId, laneId).catch((error: unknown) => {
      // Proof remains ineligible until the account server confirms membership.
      membershipRefresh.delete(key);
      logger.warn?.("cloud.runner_membership_unconfirmed", { error: String(error) });
    });
    membershipRefresh.set(key, { until: now() + 60 * 60_000, pending });
    return pending;
  };

  const ensureOnce = async (
    args: Record<string, unknown>,
    approval: CloudApproval,
    owner: CloudRunnerOwner,
    os: CloudComputerOs,
    requestedSize: CloudSizeId | null,
    attempt: RunnerAttempt,
  ): Promise<CloudRunnerSummary & { created: boolean; woke: boolean }> => {
    const chatSessionId = owner.chatSessionId;
    const shared = owner.laneId !== null;
    // A lane runner survives one chat ending; legacy per-chat runners still stop with their chat.
    const ownerEnded = () => !shared && isChatEnded(chatSessionId);
    const checkStart = () => {
      if (wasStopped(attempt)) throw stoppedError();
      if (ownerEnded()) throw chatEndedError();
    };
    const wantsCode = args.code !== false;
    const projectOriginFor = (existingOrigin?: string | null): string | null =>
      wantsCode ? normalizeOrigin(text(args, "projectOrigin") ?? existingOrigin ?? deps.projectOriginUrl?.() ?? null) : null;
    const beforeSend = () => {
      checkStart();
      attempt.sent = true;
    };
    checkStart();
    const onCloud = adeCloudComputerOs() !== null;
    const asked = { why: text(args, "why"), runs: text(args, "command") };
    // 1. Check if this chat (or its lane) already owns a live runner computer for this OS (preferring running).
    const before = await deps.readMachines();
    const candidates = before.machines
      .filter((box) => runnerOwnedBy(owner, box) && isLiveRunnerBox(box))
      .map((box) => ({ box, summary: summarizeRunner(box, before) }))
      .filter(({ summary }) => summary.os === os)
      .sort((a, b) => Number(!!b.box.runnerLaneId) - Number(!!a.box.runnerLaneId)
        || (b.box.runnerGeneration ?? 0) - (a.box.runnerGeneration ?? 0)
        || runnerStatePriority(a.box.state) - runnerStatePriority(b.box.state));
    const existing = candidates[0] ?? null;
    attempt.instanceId = existing?.box.instanceId ?? null;
    checkStart();
    const catalogBefore = cloudCatalogOf(before.account);

    const tagTargetOf = (targetShape: CloudComputerShape | null) => ({ os, shape: targetShape, sharedLaneId: owner.laneId });

    if (existing) {
      checkRunnerAvailable(existing.box);
      // One Linux runner per owner; treat requested size as a minimum so
      // app-control followed by android never silently boots a second billed VM.
      const shortfall = runnerTooSmall(existing.summary, requestedSize);
      if (shortfall) await failRunnerTooSmall(owner, approval, existing.box.instanceId, shortfall, args, checkStart);
      const existingShape = existing.summary.shape ?? (existing.summary.size ? cloudShapeOfSizeId(existing.summary.size) : null);
      if (existing.box.state === "running" && existing.box.machineKey) {
        const own = `this ${shared ? "lane" : "chat"}'s ${borrowedComputerNoun(os)}`;
        await assertNotPlanMode(approval, `Use ${own}`);
        checkStart();
        const deviceWork = deviceWorkOf(args, os, existing.summary.shape ?? null, catalogBefore);
        if (deviceWork) {
          // Started for something else: where this kind of work runs is still the person's pick.
          await deps.approve(approval, {
            action: "spend",
            title: `Use ${own}`,
            question: `Use ${own}?`,
            body: `${BRAND.NAME} uses the ${os === "mac" ? CLOUD_MAC_NAME : `${BRAND.CLOUD_NAME} computer`} this ${shared ? "lane" : "chat"} already borrowed.${shared ? " Every chat and agent in this lane shares it." : ""}`,
            confirm: "Use it",
            running: true,
            deviceWork,
            tagTarget: tagTargetOf(existingShape),
            laneStart: {
              os,
              projectOrigin: projectOriginFor(existing.summary.projectOrigin),
              specsLine: "",
            },
          }, checkStart);
        }
        checkStart();
        return { ...existing.summary, created: false, woke: false };
      }

      // Waking an asleep/stopped runner spends credits: gate through `approve` like `cloud.wake`.
      await deps.outsideAgentCheck(approval, before.account);
      checkStart();
      const box = existing.box;
      const isMac = isCloudMacMachine(box) || os === "mac";
      const card = wakeRunnerCard(box, os, {
        account: before.account,
        onCloud,
        shared,
        projectOrigin: projectOriginFor(existing.summary.projectOrigin),
        ...asked,
      });
      if (approval.by === "agent" && card.usesHours !== false && cloudOutOfHours(before.account)) {
        throw new AdeExpectedError(CLOUD_OUT_OF_HOURS_MESSAGE, "user");
      }
      await deps.approve(approval, {
        ...card,
        deviceWork: deviceWorkOf(args, os, existing.summary.shape ?? null, cloudCatalogOf(before.account)),
        tagTarget: tagTargetOf(existingShape),
      }, checkStart);
      checkStart();
      const viaAdeMcp = approval.by === "agent" && approval.viaAdeMcp === true;
      const viaCli = approval.by === "agent" && !viaAdeMcp && !approval.automation && !approval.chatSessionId && approval.viaCli === true;
      const wakeResult = await deps.machines.run({
        action: "wake",
        instanceId: box.instanceId,
        ...(viaAdeMcp ? { origin: "mcp" as const } : {}),
        ...(approval.by === "agent" ? { who: "agent" } : {}),
        ...(viaCli ? { viaCli: true } : {}),
      }, { beforeWake: beforeSend });
      checkStart();
      if (!wakeResult.ok) throw new Error(wakeResult.message);
      const ready = await waitForMachineKey(box.instanceId, now() + wokenMachineConnectWaitMs(isMac), checkStart);
      return { ...summarizeRunner(ready.box, ready.all), created: false, woke: true };
    }

    // 2. Boot a new borrowed runner via POST /cloud/launches (kind: "runner").
    const api = deps.api();
    if (!api) {
      throw new AdeExpectedError(`Sign in to ${BRAND.NAME} with ${BRAND.CLOUD_NAME} access to start a runner.`, "user");
    }
    let effectiveSize: CloudSizeId | undefined = os === "linux"
      ? (requestedSize ?? deps.readDefaultTier() ?? "small")
      : undefined;
    const projectOrigin = projectOriginFor(null);
    const name = text(args, "name") ?? (os === "mac" ? CLOUD_MAC_NAME : BRAND.CLOUD_NAME);
    const launchId = randomUUID();

    // Precheck hours, plan computer limit, and outside-agent rules before any card.
    const account = await deps.newComputerCheck(effectiveSize ?? null, os === "mac" ? "mac" : null);
    checkStart();
    await deps.outsideAgentCheck(approval, account);
    const cardContext = { account, onCloud, projectOrigin, shared, ...asked };
    let card: CloudRunnerCard;
    let shape: CloudComputerShape | null = null;
    checkStart();
    if (os === "mac") {
      const offer = cloudMacOfferOf(account);
      if (!offer) {
        throw new AdeExpectedError(
          onCloud
            ? `${BRAND.CLOUD_NAME} doesn't offer a Mac on this account. Run Linux commands directly on this computer instead.`
            : `${BRAND.CLOUD_NAME} doesn't offer a Mac on this account. Start the runner on Linux.`,
          "user",
        );
      }
      card = startMacRunnerCard(offer, cardContext);
    } else {
      const catalog = cloudCatalogOf(account);
      // A saved default that isn't offered: the nearest size that is. A size asked for is never swapped.
      const tier = requestedSize || !effectiveSize ? cloudTier(catalog, effectiveSize) : cloudOfferedSize(catalog, effectiveSize);
      if (!tier) {
        throw new AdeExpectedError(`${BRAND.CLOUD_NAME} doesn't offer that size right now. Pick another one.`, "user");
      }
      shape = tier;
      effectiveSize = tier.id;
      card = startLinuxRunnerCard(tier, cardContext);
    }
    if (card.laneStart?.os === "linux") card.laneStart = { ...card.laneStart, sizeId: effectiveSize ?? null };
    const yes = await deps.approve(approval, {
      ...card,
      launchId,
      deviceWork: deviceWorkOf(args, os, shape, cloudCatalogOf(account)),
      tagTarget: tagTargetOf(shape),
    }, checkStart).catch((error: unknown) => {
      releaseCloudTagGrant(launchId);
      throw error;
    });
    checkStart();
    if (yes.size) effectiveSize = yes.size;

    const existedBefore = new Set(before.machines.map((machine) => machine.instanceId));
    const payload: CloudRunnerLaunchRequest = {
      launchId,
      kind: "runner",
      chatSessionId,
      ...(owner.laneId ? { runnerLaneId: owner.laneId } : {}),
      ...(wantsCode && owner.laneId && deps.runnerSetupKey ? { setupKey: deps.runnerSetupKey(owner.laneId) } : {}),
      os,
      ...(effectiveSize ? cloudSizeFields(effectiveSize) : {}),
      ...(projectOrigin ? { projectOrigin } : {}),
      name,
      madeBy: yes.maker
        ? { kind: "agent", agent: yes.maker, chatSessionId: approval.by === "agent" ? approval.chatSessionId : null }
        : { kind: "person" },
    };
    logger.info?.("cloud.runner_launch_start", {
      launchId,
      chatSessionId,
      runnerLaneId: owner.laneId ?? null,
      os,
      sizeId: effectiveSize ?? null,
      hasOrigin: Boolean(projectOrigin),
    });
    // A lost reply doesn't tell us whether a stopped POST actually created a
    // runner. Read only our fresh launch id, never repeat the POST.
    const readStoppedLaunch = async () => {
      try {
        return await api.launchStatus(launchId);
      } catch (cause) {
        throw new AdeExpectedError(`Couldn't confirm whether the runner stopped. Check it in Settings › ${BRAND.CLOUD_NAME}.`, "user", { cause });
      }
    };
    let recordNow: CloudLaunchRecord = await api.startLaunch(payload, beforeSend).catch(async (error: unknown) => {
      // Never sent, or the server said no: there is no Mac. After a lost reply there may be one.
      if (!attempt.sent || (error instanceof CloudApiError && error.status >= 400 && error.status < 500)) releaseCloudTagGrant(launchId);
      if (!attempt.sent || (!attempt.stopped && !attempt.stoppedInstances.size)) throw error;
      const found = await readStoppedLaunch();
      if (!attempt.stopped && (!found.instanceId || !attempt.stoppedInstances.has(found.instanceId))) throw error;
      return found;
    });
    const deadline = now() + (os === "mac" ? MAC_READY_TIMEOUT_MS : LINUX_READY_TIMEOUT_MS);
    const ownsLaunch = () => recordNow.launchId === launchId && (!recordNow.kind || recordNow.kind === "runner")
      && (!recordNow.instanceId || !existedBefore.has(recordNow.instanceId))
      && (!recordNow.runner || (runnerFactsMatchOwner(owner, recordNow.runner) && recordNow.runner.os === os));
    const sleepLateRunner = async () => {
      const id = recordNow.instanceId;
      if (!id || !ownsLaunch() || !wasStopped(attempt) || attempt.superseded.has(id)) return;
      try {
        const result = await deps.machines.run({ action: "sleep", instanceId: id }, {
          lateRunnerCleanup: () => { if (attempt.superseded.has(id)) checkStart(); },
        });
        if (!result.ok && !attempt.superseded.has(id)) throw new Error(result.message);
      } catch (sleepError) {
        logger.warn?.("cloud.runner_late_sleep_failed", { instanceId: id, error: String(sleepError) });
        throw new AdeExpectedError(`The runner couldn't be put to sleep. Stop it in Settings › ${BRAND.CLOUD_NAME}.`, "user", { cause: sleepError });
      }
    };

    while (recordNow.state !== "done") {
      attempt.instanceId = recordNow.instanceId ?? null;
      if (ownerEnded()) {
        // Cancelled so it makes nothing more. What it already made goes with the chat's other runners (`cloudRunnerRelease.ts`).
        const { launchId: endedLaunchId } = recordNow;
        await api.cancelLaunch(endedLaunchId).catch((error: unknown) => {
          logger.warn?.("cloud.runner_launch_chat_ended_cancel_failed", {
            launchId: endedLaunchId,
            chatSessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
        throw chatEndedError();
      }
      if (recordNow.state === "failed" || recordNow.state === "cancelled") {
        if (!recordNow.instanceId) releaseCloudTagGrant(launchId);
        throw new Error(recordNow.error || `${BRAND.CLOUD_NAME} runner failed to start.`);
      }
      // Sleep may have reached the server before the start returned. Reapply
      // it without cancelling the launch, which can delete the computer.
      if (wasStopped(attempt) && (!attempt.stopped || (recordNow.instanceId && attempt.superseded.has(recordNow.instanceId)))) {
        await sleepLateRunner();
        checkStart();
      }
      if (!attempt.stopped && recordNow.state === "needs_approval" && recordNow.approval?.url) {
        throw new AdeExpectedError(
          `${BRAND.CLOUD_NAME} needs approval to finish starting this runner: open ${recordNow.approval.url} (code ${recordNow.approval.userCode}).`,
          "user",
        );
      }
      if (attempt.stopped || now() >= deadline) {
        // The server may reuse a launch for the same chat and OS. Only cancel
        // our own unfinished create, never another launch or a reused computer.
        if (ownsLaunch() && typeof api.cancelLaunch === "function") {
          let cancelled = false;
          let keptComputerId: string | null = null;
          const id = recordNow.instanceId;
          const superseded = stoppedError();
          const beforeCancel = () => {
            // Cancelling can delete the computer. Recheck on every send,
            // including after the account token has been refreshed.
            if (id && (attempt.superseded.has(id) || hasPendingWake(attempt.scope, id))) throw superseded;
          };
          try {
            beforeCancel();
            const cancelResult = await api.cancelLaunch(recordNow.launchId, { beforeSend: beforeCancel });
            cancelled = true;
            keptComputerId = cancelResult?.keptComputerId ?? null;
            if (!keptComputerId) releaseCloudTagGrant(launchId);
          } catch (error: unknown) {
            if (attempt.stopped && (error === superseded || (error instanceof CloudApiError && error.code === "launch_started"))) {
              // The server may have finished between the last read and Cancel.
              // Sleep only the same owned runner, respecting a newer wake.
              if (error instanceof CloudApiError) recordNow = await readStoppedLaunch();
              if (recordNow.instanceId && (!id || id === recordNow.instanceId) && ownsLaunch()) {
                await sleepLateRunner();
                throw stoppedError();
              }
            }
            logger.warn?.(attempt.stopped ? "cloud.runner_launch_stop_failed" : "cloud.runner_launch_timeout_cancel_failed", {
              launchId: recordNow.launchId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          const note = keptComputerId
            ? `cancelled the launch, but kept computer ${keptComputerId} because it was already in use — stop or delete it in Settings › ${BRAND.CLOUD_NAME}`
            : cancelled
              ? "cancelled the unfinished launch"
              : `couldn't cancel it automatically — check Settings › ${BRAND.CLOUD_NAME}`;
          if (attempt.stopped) throw new AdeExpectedError(`Stopped waiting for the runner (${note}).`, "user");
          throw new AdeExpectedError(
            os === "mac"
              ? `Timed out waiting for a free ${CLOUD_MAC_NAME} runner (${note}). Try again in a moment.`
              : `Timed out waiting for the ${BRAND.CLOUD_NAME} runner to finish starting (${note}). Try again in a moment.`,
            "user",
          );
        }
        checkStart();
        throw new Error(`Timed out waiting for the ${BRAND.CLOUD_NAME} runner to finish starting. ${WOKEN_MACHINE_STILL_STARTING}`);
      }
      await sleep(POLL_MS);
      if (wasStopped(attempt)) continue;
      try {
        recordNow = await api.launchStatus(recordNow.launchId);
      } catch (error) {
        // Stop during a failed read can still settle the last known launch.
        if (!wasStopped(attempt)) throw error;
      }
    }
    if (!recordNow.instanceId) {
      throw new Error(`${BRAND.CLOUD_NAME} runner finished without an instance id.`);
    }
    const created = !existedBefore.has(recordNow.instanceId) && recordNow.launchId === launchId;
    attempt.instanceId = recordNow.instanceId;
    let ready: Awaited<ReturnType<typeof waitForMachineKey>>;
    try {
      ready = await waitForMachineKey(
        recordNow.instanceId,
        Math.max(deadline, now() + wokenMachineConnectWaitMs(os === "mac")),
        checkStart,
      );
      checkStart();
    } catch (error) {
      // Stop's list may predate this response. A finished launch can't be
      // cancelled. Sleep only the new runner belonging to this request.
      await sleepLateRunner();
      throw error;
    }
    const summary = summarizeRunner(ready.box, ready.all);
    // A size the person picked on the card stands for the one asked for.
    const shortfall = runnerTooSmall(summary, yes.size ? null : requestedSize);
    if (shortfall) await failRunnerTooSmall(owner, approval, ready.box.instanceId, shortfall, args, checkStart);
    logger.info?.("cloud.runner_launch_ready", {
      launchId: recordNow.launchId,
      instanceId: ready.box.instanceId,
      machineKey: ready.box.machineKey,
      runnerLaneId: owner.laneId ?? null,
      created,
    });
    return { ...summary, created, woke: false };
  };

  const actions = {
    /** Read-only: lists this chat's (or its lane's) borrowed DAEX Cloud runners without waking anything. */
    async runner_status(rawArgs?: unknown) {
      const args = record(rawArgs);
      const chatSessionId = resolveChatSessionId(args);
      const owner: CloudRunnerOwner = deps.resolveRunnerLaneId
        ? await resolveRunnerOwner(chatSessionId)
        : { chatSessionId, laneId: null };
      const all = await deps.readMachines();
      const runners = all.machines
        .filter((box) => runnerOwnedBy(owner, box))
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
      const args = record(rawArgs);
      const approval = readApproval(args);
      const chatSessionId = resolveChatSessionId(args);
      const rawOs = text(args, "os")?.toLowerCase() ?? "linux";
      if (rawOs !== "linux" && rawOs !== "mac") {
        throw new AdeExpectedError("Pick --os linux or --os mac.", "user");
      }
      const os: CloudComputerOs = rawOs;
      const refusal = cloudRunnerSameOsRefusal(os);
      if (refusal) {
        const [tools, runner] = os === "mac" ? ["macOS", "Mac"] : ["Linux", "Linux"];
        throw new AdeExpectedError(
          `${refusal.sentence} Run ${tools} tools directly here instead of starting a second ${runner} runner (or pass ${refusal.borrowOther}).`,
          "user",
        );
      }
      const rawSize = (text(args, "size") ?? text(args, "sizeId"))?.toLowerCase();
      let requestedSize: CloudSizeId | null = null;
      if (rawSize && rawSize !== "auto") {
        if (os === "mac") {
          throw new AdeExpectedError(`A ${CLOUD_MAC_NAME} has one size: leave out --size.`, "user");
        }
        requestedSize = cloudRunnerSizeId(rawSize);
        if (!requestedSize) {
          throw new AdeExpectedError(`Choose ${CLOUD_TIER_IDS.join(", ")}, or a Linux shape id.`, "user");
        }
      }

      const owner: CloudRunnerOwner = deps.resolveRunnerLaneId
        ? await resolveRunnerOwner(chatSessionId)
        : { chatSessionId, laneId: null };
      // Register before the first wait so Stop also reaches a pending permission check.
      const allowed = assertNotPlanMode(approval, `Borrow a ${BRAND.CLOUD_NAME} computer for this ${owner.laneId ? "lane" : "chat"}`);
      const { map: inFlightEnsure, prefix, scope } = inFlightMap();
      const key = `${prefix}${runnerFlightOwnerKey(owner)}\u0000${os}`;
      const existingFlight = inFlightEnsure.get(key);
      if (existingFlight && !wasStopped(existingFlight.attempt)) {
        const waiter = { map: inFlightEnsure, key, attempt: existingFlight.attempt };
        joining.add(waiter);
        const finish = trackPendingWake(waiter.attempt.scope, waiter.attempt.stoppedInstances);
        try {
          await allowed;
          // The joiner's own permissions still apply, even though someone else's approval started the machine.
          await deps.outsideAgentCheck(approval);
          await registerOwner(owner);
          const result = await existingFlight.run;
          if (wasStopped(waiter.attempt)) throw stoppedError();
          // The start in flight may have been for a smaller size.
          const shortfall = runnerTooSmall(result, requestedSize);
          if (shortfall) {
            await failRunnerTooSmall(owner, approval, result.instanceId, shortfall, args, () => {
              if (wasStopped(waiter.attempt)) throw stoppedError();
            });
          }
          return result;
        } finally {
          joining.delete(waiter);
          finish();
        }
      }
      const attempt: RunnerAttempt = { scope, sent: existingFlight?.attempt.sent, stoppedInstances: new Set(), superseded: new Set() };
      // The computer list's Sleep action can stop a borrowed runner too.
      const finish = trackPendingWake(scope, attempt.stoppedInstances, attempt.superseded, () => attempt.stopped === true);
      const run = allowed.then(async () => {
        // An already sent launch can be reused by the server. Let its cancellation
        // finish before the next launch, without inheriting the old result.
        if (existingFlight?.attempt.sent) {
          await existingFlight.run.catch(() => undefined);
          attempt.sent = false;
        }
        await registerOwner(owner);
        return ensureOnce(args, approval, owner, os, requestedSize, attempt);
      })
        .finally(() => {
          attempt.settled = true;
          finish();
          if (inFlightEnsure.get(key)?.run !== run) return;
          // A rejected permission check must not drop an earlier cleanup.
          if (existingFlight?.attempt.sent && !existingFlight.attempt.settled) inFlightEnsure.set(key, existingFlight);
          else inFlightEnsure.delete(key);
        });
      inFlightEnsure.set(key, { attempt, run });
      return await run;
    },

    /** Sleeps/stops (or deletes when `delete: true`) this chat's (or its lane's) borrowed runner(s). */
    async runner_stop(rawArgs?: unknown) {
      const args = record(rawArgs);
      const approval = readApproval(args);
      const chatSessionId = resolveChatSessionId(args);
      const owner: CloudRunnerOwner = deps.resolveRunnerLaneId
        ? await resolveRunnerOwner(chatSessionId)
        : { chatSessionId, laneId: null };
      const shared = owner.laneId !== null;
      const wantDelete = args.delete === true;
      const onlyInstanceId = text(args, "instanceId");
      const { map, prefix } = inFlightMap();
      // Delete needs its own approval. Only the approved machine actions below
      // may cancel those wakes, and only for the computers being deleted.
      const pending = wantDelete ? [] : ["linux", "mac"].map((os) => {
        const key = `${prefix}${runnerFlightOwnerKey(owner)}\u0000${os}`;
        const waiters = [...joining].filter((waiter) => waiter.map === map && waiter.key === key);
        return { key, os, attempt: map.get(key)?.attempt, waiters };
      });
      await assertNotPlanMode(approval, `${wantDelete ? "Delete" : "Stop"} this ${shared ? "lane's" : "chat's"} borrowed computer`);
      // A runner waiting for approval has no machine yet. Detach its promise so
      // a later intentional start doesn't inherit the old approval or its result.
      let cancelled = false;
      let sent = false;
      for (const { key, attempt, waiters } of pending) {
        for (const waiter of waiters) {
          if (onlyInstanceId) waiter.attempt.stoppedInstances.add(onlyInstanceId);
          else waiter.attempt.stopped = true;
        }
        if (!attempt || map.get(key)?.attempt !== attempt) continue;
        if (onlyInstanceId && attempt.instanceId !== onlyInstanceId) {
          if (attempt.instanceId === undefined) attempt.stoppedInstances.add(onlyInstanceId);
          continue;
        }
        attempt.stopped = true;
        if (attempt.instanceId) cancelPendingWakes(attempt.scope, attempt.instanceId);
        if (attempt.sent) sent = true;
        else {
          map.delete(key);
          cancelled = true;
        }
      }
      const all = await deps.readMachines();
      const targets = all.machines.filter((box) =>
        runnerOwnedBy(owner, box) && (!onlyInstanceId || box.instanceId === onlyInstanceId),
      );
      targets.forEach(checkRunnerAvailable);
      const sharedTargets = targets.some((box) => Boolean(box.runnerLaneId?.trim()));
      // A targeted stop can finish its list before the start's first list.
      // Disconnect that attempt as soon as we know which OS the target owns.
      if (onlyInstanceId && targets.length && isLiveRunnerBox(targets[0]!)) {
        const targetOs = targets[0]!.os === "mac" ? "mac" : "linux";
        const entry = pending.find(({ os }) => os === targetOs);
        const another = all.machines.some((box) => runnerOwnedBy(owner, box) && box.instanceId !== onlyInstanceId
          && (box.os === "mac" ? "mac" : "linux") === targetOs && isLiveRunnerBox(box));
        if (!another && entry?.attempt && entry.attempt.instanceId === undefined && map.get(entry.key)?.attempt === entry.attempt) {
          entry.attempt.stopped = true;
          map.delete(entry.key);
          cancelled = true;
        }
      }
      const pendingMessage = sent
        ? "A runner start request already went out. Check runner status and stop it if needed."
        : cancelled ? "Cancelled a pending runner start." : "";
      if (!targets.length) {
        return {
          chatSessionId,
          stopped: [] as string[],
          results: [] as CloudRunnerStopItem[],
          deleted: false,
          message: pendingMessage || `This ${shared ? "lane" : "chat"} has no active ${BRAND.CLOUD_NAME} runner.`,
        };
      }
      if (wantDelete) {
        const onCloud = adeCloudComputerOs() !== null;
        await deps.approve(approval, deleteRunnerCard({
          os: targets.length === 1 ? (isCloudMacMachine(targets[0]!) ? "mac" : "linux") : null,
          count: targets.length,
          shared: sharedTargets,
          onCloud,
          // A shared lane runner is the whole lane's, never one chat's to delete unattended.
          madeByThisChat: !sharedTargets && approval.by === "agent" && approval.chatSessionId === chatSessionId,
        }));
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
                who: box.runnerLaneId ? null : (approval.by === "agent" && approval.chatSessionId ? `chat ${approval.chatSessionId}` : null),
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
      const sharedImpact = sharedTargets ? ` This lane shares ${stopped.length === 1 ? "it" : "them"} across its chats and agents.` : "";
      const summary = `${verb} ${stopped.length} ${BRAND.CLOUD_NAME} runner${stopped.length === 1 ? "" : "s"}.${sharedImpact}`
        + (pendingMessage ? ` ${pendingMessage}` : "")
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
