import { createHash, randomUUID } from "node:crypto";
/**
 * The `cloud` action domain's machine verbs, behind `ade cloud …`: status
 * (the whole account in one read), list, sleep, wake, resize, update,
 * delete, hours, a lane on its own computer, and clearing caches.
 * `list` and `hours` are narrow views of the reads `status` makes.
 *
 * What adds a computer (a new lane) refuses before any card
 * when the account is out of hours, uses all its computers, or has a full
 * disk, with the same sentence `status` gives in `canStartLane`.
 *
 * Account-level like the rest of the integration: each acts on the account's
 * cloud machines, from whichever brain is asked, and takes no pin.
 *
 * Spending hours and deletes ask first. A person's own client (the desktop,
 * web or phone) already decided. An agent's or scout's call raises an approval
 * card in its own chat, which gives up after five minutes. Plan mode says no
 * to all of it.
 *
 * A new computer always asks the person, full-auto chats included, unless they
 * saved an always-allow rule for it. A Mac, the DAEX Cloud iPhone, a size
 * change and a delete of a computer the chat didn't make ask too. An automation
 * never asks: saving it was the yes to the computers, Macs and iPhones it and
 * its agent start, and credits and the plan's computers are its caps. What is left (waking a Linux computer, updating
 * one, deleting its own) a full-auto chat, an automation, the terminal CLI and
 * an outside app on ADE MCP do alone while there are credits, except that a
 * delete from an outside app always needs the person. The CLI and outside apps
 * have no chat, so they ask on a native card. Where nobody can answer, the
 * answer is no. Every answer ADE gives itself leaves a line in the chat (or
 * the log, with no chat).
 *
 * A disk grow (`grow_disk`) on the computer the agent runs on is the one
 * change an agent makes alone, unattended too: up to its size's disk maximum
 * it only restarts the computer, and ADE continues the chat after it. Past the size's maximum the
 * answer names it, and the agent asks for a bigger size.
 */

import { AdeExpectedError } from "../../../shared/expectedError";
import { pauseAdeToolDeadline } from "../ai/tools/toolDeadline";
import {
  ADE_CLOUD_APPROVAL_METADATA_KEY,
  CLOUD_ALWAYS_ALLOW_MAX_RULES,
  CLOUD_HOURS_UNKNOWN_MESSAGE,
  CLOUD_MADE_BY_CHAT_METADATA,
  CLOUD_OUT_OF_HOURS_MESSAGE,
  CLOUD_OUTSIDE_AGENT_FREE_CODE,
  CLOUD_OUTSIDE_AGENT_FREE_MESSAGE,
  CLOUD_ALWAYS_ALLOW_FULL_SENTENCE,
  activeCloudAlwaysAllowRules,
  cloudAgentUseAnswerOf,
  cloudAlwaysAllowIsWidened,
  cloudAlwaysAllowRuleId,
  cloudCatalogOf,
  cloudHoursLeftMilli,
  cloudHoursRate,
  cloudInstanceType,
  cloudKindLabel,
  cloudOutsideAgentsAllowed,
  cloudMachineKindOf,
  cloudShapeFor,
  cloudOutOfHours,
  cloudUnattendedHoursBlock,
  describeCloudAlwaysAllowRule,
  findMatchingCloudAlwaysAllow,
  normalizeCloudAlwaysAllowRules,
  cloudLinuxLastNoAt,
  normalizeCloudLinuxRefusedAt,
  parseCloudAlwaysAllowRulesStrict,
  shortCloudProjectLabel,
  withCloudAgentUseAnswer,
  type CloudAccountState,
  type CloudAgentAlwaysAllowOs,
  type CloudAgentAlwaysAllowRule,
  type CloudAgentMaker,
  type CloudAlwaysAllow,
  type CloudCatalog,
  cloudShapeById,
  describeCloudHoursUse,
  describeCloudMachineSize,
  formatCloudHoursRate,
  type CloudMachine,
  type CloudMachineActionResult,
  type CloudMachineKind,
  type CloudMachinesResult,
  type CloudShapeId,
  type CloudInviteRedeemOutcome,
  type CloudReferralSummary,
  CLOUD_SPONSORED_NEED_MAX_CHARS,
} from "../../../shared/adeCloud";
import {
  CLOUD_LANE_APPROVAL_METADATA_KEY,
  CLOUD_LANE_APPROVAL_QUESTION_ID,
  CLOUD_USE_NO,
  CLOUD_USE_NO_VALUE,
  CLOUD_USE_ONCE,
  CLOUD_USE_QUESTION,
  CLOUD_USE_SIZE_QUESTION_ID,
  CLOUD_USE_YES,
  isCloudLaneApprovalAlwaysValue,
  type CloudLaneApprovalAlwaysOption,
  type CloudLaneApprovalCardMetadata,
} from "../../../shared/cloudLaneApprovalCard";
import { normalizeGitRemoteIdentity } from "../../../shared/crossMachineHandoff";
import {
  clampCliNativePermissionModes, clampGenericPermissionMode, permissionCeilingClamp,
  permissionFieldsForLevel, SESSION_PERMISSION_FIELDS, type PermissionLevel,
} from "../../../shared/permissionLadder";
import { clampLaunchProfilePermissionMode, isLaunchProfile } from "../../../shared/cliLaunch";
import { readRequestedWorkGroup, type SessionWorkGroup } from "../../../shared/workGroups";
import { withAgentMadeLead, withoutLeadConfig } from "../../../shared/lead";
import { getErrorMessage } from "../shared/utils";
import type { CloudLogger, CloudProvider } from "./cloudProvider";
import type { CloudApiClient } from "../../../shared/cloudApiClient";
import type { CloudLaneAccount } from "./cloudLaneAccount";
import { buildCloudLaneVerbs } from "./cloudLaneVerbs";
import { withBorrowedLead } from "../../../shared/cloudRunnerDeleteWords";
import { clipReason, readApproval, record, text } from "./cloudActionArgs";
import { buildCloudTierRequestActions } from "./cloudTierRequestActions";
import { buildCloudRunnerActions } from "./cloudRunnerActions";
import { moveCloudMachineOnServer } from "./cloudMachineCopy";
import { takeCloudTagGrant, type CloudTagTarget } from "./cloudRunnerMentionApproval";
import type { CloudRunnerLaneResolver } from "./cloudRunnerOwner";
import type { CloudLaneLaunchBrainHost } from "./cloudLaneLaunchBrainHost";
import type { CloudDiskGrowAnswer, CloudDiskGrowHost } from "./cloudDiskGrowHost";
import { cloudAllSizes, cloudKnownSize, cloudMemoryDownText, cloudNearestTier, cloudOfferedSize, cloudOlderShapeId, cloudShapeOfSizeId, cloudSizeFields, cloudSizeIdOf, cloudSizeNoun, cloudSizeOfFields, cloudSizeOfWord, cloudSizeShortLabel, cloudSizeSpecs, cloudTierPriceText, cloudTierRateLabel, cloudTiers, isCloudTierId, type CloudSizeId, type CloudTier } from "../../../shared/cloudTiers";
import { cloudCreditScaleOf, cloudUnitWords, type CloudUnitWords } from "../../../shared/cloudUnitWords";
import { cloudAdsViewOf, cloudPriceNowText, cloudPricingOf } from "../../../shared/cloudAdPriceWords";
import { CLOUD_MAC_NAME, cloudMacOfferOf, cloudMacProviderRefusal, cloudMacRateText, cloudResizeRefusal, isCloudMacMachine } from "../../../shared/cloudMac";
import { isAdeCloudMac } from "./cloudComputerRules";
import { cloudLaneLaunchStartRefusal, cloudLaneStartBlock, PROJECT_ADDRESS_UNREADABLE, type CloudLaneLaunchStatus, type CloudLaneMachine } from "../../../shared/cloudLaneLaunch";
import type { ChatLaunchArgs, ChatLaunchChatArgs } from "../../../shared/types";
import { CLOUD_AUTO_SIZE_STEPS } from "../../../../../account-directory/src/cloud/contract";
import type { AdeCardPayload, AdeCardRead } from "../../../shared/adeCard";
import { buildSponsoredPickCard } from "../../../shared/sponsoredPick";
import { buildCloudAccountStatus, type CloudAccountStatus } from "./cloudAccountStatus";
import { captureCloudLaneAnalytics, type CloudLaneAnalyticsCapture } from "./cloudLaneAnalytics";
import type { createCloudMachines } from "./cloudMachines";
import { cancelPendingWakes, withPendingWake } from "./cloudPendingWakes";
import { CLOUD_PHONE_MODELS, cloudPhoneDeviceOf, isCloudPhoneProviderChoice, type CloudPhoneDevice, type CloudPhoneProviderChoiceAnswer, CLOUD_PHONE_IDLE_MINUTES } from "../../../shared/cloudPhone";
import { refuseStaleAlwaysAllow, type CloudAlwaysAllowChange, type CloudAlwaysAllowStore } from "./cloudAlwaysAllow";
import type { CloudUseHost } from "../chat/agentChatService";
import {
  CLOUD_USE_NO_MESSAGE,
  CLOUD_USE_UNCHECKED_MESSAGE,
  cloudUseAccountMark,
  cloudUseNewerThan,
  cloudUseQuestionOf,
  type CloudUseAnswerStore,
  type CloudUseChats,
  type CloudUseNewer,
  type CloudUseSaved,
} from "./cloudUseQuestion";
import type { CloudExternalApprovalRequester } from "./cloudExternalApprovalBroker";
import {
  isCloudExternalApprovalChoice,
  type CloudExternalApprovalAnswer,
} from "../../../shared/cloudExternalApproval";
import type { CloudDesktopActions } from "./cloudDesktopActions";
import type { DevicePickService } from "../devicePicks/devicePickService";
import { DEVICE_PLACE_CLOUD_IPHONE, type DevicePickKind, type DevicePlaceId } from "../../../shared/devicePicks";
import { BRAND } from "../../../shared/brand";

/** The kind of device work a cloud start is for, and the place it starts. `why`: what the agent wants it for. */
export type CloudDeviceWork = {
  kind: DevicePickKind;
  place: DevicePlaceId;
  why?: string | null;
  /** It costs more than the place's card names, so it also asks on its own card. */
  asksItself?: boolean;
};

/**
 * Who is asking, stamped by the RPC server from the caller's session; never
 * taken from the arguments. `viaAdeMcp`: an outside AI app on an ADE MCP
 * connection with write access. It has no chat and nobody watches it, so it
 * is an unattended agent, never a person. `automation`: a rule's own run (an
 * `ade-action` step, or the run's lane on ADE Cloud), which has no chat to ask
 * in. Only in-process callers set it; the RPC server rebuilds `approval` for
 * every outside call.
 */
export type CloudApproval =
  | { by: "person" }
  | { by: "agent"; chatSessionId: string | null; viaAdeMcp?: boolean; viaCli?: boolean; automation?: boolean };

export type { CloudAccountStatus, CloudCanStartLane, CloudCanStartLaneCode, CloudStatusComputer } from "./cloudAccountStatus";

/** What a desktop does for the brain over the bridge (`cloudDesktopActions.ts`). */
export type CloudDesktopBridge = CloudDesktopActions;

/** Who a chat caller is for "Always allow this agent": a scout (canonical botId across machines) or a single chat. */
export type CloudCallerIdentity = {
  kind: "scout" | "chat";
  id: string;
  label: string | null;
};

export type CloudChatApprovals = {
  requestChatInput(args: {
    chatSessionId: string;
    title: string;
    body: string;
    timeoutMs?: number;
    /** False: the chat and its agent go on while the card is open. */
    blocking?: boolean;
    signal?: AbortSignal;
    allowsFreeform?: boolean;
    providerMetadata?: Record<string, unknown>;
    questions?: Array<{
      id?: string;
      header?: string;
      question: string;
      /** One line under the question: what the yes does. */
      impact?: string;
      options?: Array<{ label: string; value?: string; description?: string; recommended?: boolean }>;
      allowsFreeform?: boolean;
    }>;
  }): Promise<{ decision: string; answers: Record<string, string[]>; timedOut?: boolean; byPerson?: boolean }>;
  /**
   * The chat's permission level, read from the project that holds the chat (a
   * `--project-root` call runs in another project than the asking chat's).
   * Null, or the chat service's default, when no project on this brain holds it.
   */
  permissionLevel(chatSessionId: string): PermissionLevel | null | Promise<PermissionLevel | null>;
  /**
   * Resolves whether `chatSessionId` belongs to a scout/CTO (canonical botId,
   * holds on every machine) or a regular chat (this chat only). Unset where
   * the chat service can't tell (falls back to `{ kind: "chat", id: chatSessionId }`).
   */
  callerIdentity?: (chatSessionId: string) => Promise<CloudCallerIdentity | null>;
  /** An automation that the person saved runs the chat, so it may spend without a card. */
  isAutomationRun(chatSessionId: string): Promise<boolean>;
  /** Verified by the runtime holding the caller, never by a launch argument. */
  isTrackedCli?(sessionId: string): Promise<boolean>;
  /** Any automation runs the chat, also one that an agent saved, or the chat can't be read. */
  runsInAutomation(chatSessionId: string): Promise<boolean>;
  /** The chat is a subagent's (ADE started it under another chat). Unset where the chat service can't tell. */
  isSubagentChat?: (chatSessionId: string) => Promise<boolean>;
  /**
   * Plans the Workstream Group for a cloud lane chat started by `chatSessionId`
   * in the same repository (inheriting the caller's group or minting one for
   * both). Returns null for scouts, automations, personal/other-repo chats, or
   * manually ungrouped parents.
   */
  planWorkGroup?: (
    chatSessionId: string,
    options: { originUrl: string | null },
  ) => Promise<{ group: SessionWorkGroup; createdForParent: boolean } | null>;
  /** Persists a newly minted Workstream Group onto the calling chat after the cloud launch succeeds. */
  setParentWorkGroup?: (chatSessionId: string, group: SessionWorkGroup) => Promise<void>;
  notice(chatSessionId: string, message: string): void;
  /** Posts a card in the chat (a tier change request). Unset where the chat service can't. */
  postCard?: (chatSessionId: string, card: AdeCardPayload) => Promise<void>;
  /** The chat's cards of one variant as its transcript holds them now, oldest first. Unset where the chat service can't. */
  readCards?: (chatSessionId: string, variant: AdeCardPayload["variant"]) => Promise<AdeCardRead[]>;
  /**
   * Tells the chat's agent something in ADE's words: a host-authored wake
   * (`hostContinuation`), never a message from the person. It waits for the
   * turn to end when one runs. Unset where the chat service can't.
   */
  tellAgent?: (chatSessionId: string, text: string) => Promise<void>;
  /**
   * A note the chat's agent reads once ahead of its next turn, with no turn
   * of its own (the restart-note channel). Plain text: the chat service adds
   * the "ADE note:" prefix. Fails when the chat didn't take it. Unset where
   * the chat service can't.
   */
  noteForNextTurn?: (chatSessionId: string, note: string) => Promise<void>;
  /**
   * For a size change of the computer this chat runs on: true when that
   * computer restarted since `askedAt` and the person wrote in the chat after
   * it (by this computer's own clock and transcript).
   */
  chatResumedSince?: (chatSessionId: string, askedAt: string | null) => Promise<boolean>;
  /** What the account's one question needs from the chats. Unset where the chat service can't: the question then shows in the asking chat and nobody is told later. */
  cloudUse?: CloudUseChats;
};

const NO_CLOUD_USE_CHATS: CloudUseChats = {
  rootOf: async (chatSessionId) => chatSessionId,
  turnOf: async () => null,
  canTell: async () => false,
  tell: async () => undefined,
  note: async () => undefined,
  closeStale: async () => undefined,
};

export type CloudAgentActionDeps = {
  /** Stable signed-in account id for sharing in-flight runner start locks across rebuilt action bundles. */
  accountScope?: (() => string | null) | null;
  /** Where the person's answers to the account's one question outlive a restart (`cloudUseQuestion.ts`). */
  answers?: CloudUseAnswerStore | null;
  machines: ReturnType<typeof createCloudMachines>;
  alwaysAllow: CloudAlwaysAllowStore;
  /** ADE Cloud lane launches this brain owns (`lane_launch*`); null where it can't own them. */
  laneLaunch?: (() => CloudLaneLaunchBrainHost | null) | null;
  /** The project's git origin, for a lane launch that doesn't name one. */
  projectOriginUrl?: (() => string | null) | null;
  /** A second read after that null: the address after all, or `unknown` when Git gave no answer. */
  inspectProjectOrigin?: (() => Promise<{ url: string | null; unknown: boolean } | null>) | null;
  /**
   * Every address of the repository at `address` (`github.com/owner/name`) this
   * computer proved, itself included: a renamed repository keeps its
   * always-allow rules. Left out: the exact address only.
   */
  repositoryAddresses?: ((address: string) => readonly string[]) | null;
  /**
   * The person's saved size for new lanes (`cloudDefaultTier` in the account
   * settings), as stored: undefined when nothing is saved, null when this
   * ADE can't read the account settings. Leave the dep out for "can't read".
   */
  savedDefaultTier?: (() => unknown) | null;
  approvals: CloudChatApprovals | null;
  /** Native out-of-chat approval cards (DAEX desktop app + phone push) for terminal CLI and DAEX MCP callers. */
  externalApprovals?: CloudExternalApprovalRequester | null;
  /** The device picks of the project that holds a chat; null when this brain doesn't hold it. */
  devicePicks?: ((chatSessionId: string) => Promise<Pick<DevicePickService, "authorize" | "resolve"> | null>) | null;
  /** The disk grower of the ADE Cloud computer this brain runs on (`cloudDiskGrowHost.ts`); null anywhere else. */
  diskGrow?: (() => CloudDiskGrowHost | null) | null;
  /** This runtime's project root on this computer: where a grow's chat card goes after the restart. */
  projectRoot?: string | null;
  /** One coarse outcome per cache clear (cloudLaneAnalytics.ts); never the computer. */
  analytics?: CloudLaneAnalyticsCapture;
  /**
   * The account's lanes, saved chats, CLI copies, backups and server jobs
   * (`cloudLaneVerbs.ts`): the shared lane core, the provider and the account
   * server. Null where this ADE can't reach the account.
   */
  lanes?: {
    account: () => CloudLaneAccount;
    client: () => Promise<CloudProvider>;
    api: () => CloudApiClient | null;
  } | null;
  /** True when a chat has been deleted while its borrowed runner is still starting (`cloudRunnerActions.ts`). */
  chatEnded?: ((chatSessionId: string) => boolean) | null;
  /**
   * Trusted host resolver from a requesting chat to its lane; null for a
   * confirmed personal/non-lane chat, throws when unknown. Never taken from
   * action arguments; used only to scope runner ownership, never permissions.
   */
  resolveRunnerLaneId?: CloudRunnerLaneResolver | null;
  runnerSetupKey?: (laneId: string) => string;
  registerRunnerMembership?: (chatId: string, laneId: string) => Promise<void>;
  /** The title of a chat or CLI session of any open project on this machine; null for one it doesn't hold. Opens no project. */
  chatTitle?: ((chatSessionId: string) => Promise<string | null>) | null;
  logger?: CloudLogger;
};

/** What a start of a lane computer says on its card. */
export type CloudLaneStartAsk = {
  os: CloudAgentAlwaysAllowOs;
  projectOrigin: string | null;
  specsLine: string;
  detailLine?: string | null;
  /** The plan and prices the card was made from. Null: they couldn't be read, so no price is said and an agent's start waits. */
  account?: CloudAccountState | null;
  macOffered?: boolean;
  /** The computer it wakes: two can have the same name. */
  instanceId?: string | null;
  /** For the account's one question: the size it starts at (the person may change it), the lane or task, and the agent's reason. */
  sizeId?: CloudSizeId | null;
  /** The bigger sizes that start may move to by itself, with their rates. */
  sizeNote?: string | null;
  task?: string | null;
  why?: string | null;
  /** What it starts, in the agent's own words (a prompt, a command): never shown, it only tells two starts apart. */
  runs?: string | null;
};

/**
 * The same start keeps its key when the agent runs its command again: what it
 * runs, the reason on the card, the task, the repository, the computer it
 * wakes, the size, its price, and the bigger sizes DAEX may move it to by
 * itself (`detailLine`). Never a launch id or a time. A yes to one never
 * covers another.
 */
const cloudUseKeyOf = ({ title, laneStart }: { title: string; laneStart?: CloudLaneStartAsk }): string =>
  createHash("sha256").update(JSON.stringify([
    title, laneStart?.runs ?? "", laneStart?.why?.trim() ?? "", laneStart?.task?.trim() ?? "", laneStart?.projectOrigin ?? "", laneStart?.instanceId ?? "", laneStart?.sizeId ?? "", laneStart?.specsLine ?? "", laneStart?.detailLine ?? "",
  ])).digest("hex");

/** An approval card that gives up: nobody watching must never hold an agent. */
const APPROVAL_TIMEOUT_MS = 5 * 60_000;
/** The biggest disk an agent's `grow_disk` may name, in GB (`--free` or `--disk`). */
const GROW_DISK_MAX_GB = 1000;

/** The chat to credit a machine to: an agent's own chat, never a person's. */
function madeByChat(approval: CloudApproval): string | null {
  return approval.by === "agent" ? approval.chatSessionId : null;
}

/**
 * An agent's ask ADE turned down (no chat to ask in, plan mode, the person
 * said no). The agent reads why and acts on it: an answer, not a fault, so it
 * stays out of Sentry issues (`shared/expectedError.ts`).
 */
export class CloudDeclined extends AdeExpectedError {
  readonly code = "cloud_declined";
  /** The person answered the card with No (not a timeout, a closed card, or a refusal with no card). */
  readonly saidNo: boolean;
  constructor(message: string, options: { saidNo?: boolean } = {}) {
    super(message, "user");
    this.name = "CloudDeclined";
    this.saidNo = options.saidNo === true;
  }
}

const PRICES_UNREADABLE_MESSAGE =
  `${BRAND.NAME} couldn't read your plan and its prices just now, so it didn't ask and nothing started. Run the command again in a moment.`;

/** Where a person starts a lane on ADE Cloud when the caller has no chat to ask in. */
const CLOUD_LANE_PERSON_PLACE =
  `Start it in the ${BRAND.NAME} app (pick ${BRAND.CLOUD_NAME} under Run on in a new chat), or ask for it in a ${BRAND.NAME} chat, where ${BRAND.NAME} can ask you.`;

/**
 * The sizes ADE may move a default-size launch to by itself
 * (`CLOUD_AUTO_SIZE_STEPS`), with the catalog's rate for each, for the card
 * that starts it; null when no step starts at its size. No full stop.
 */
function moveUpWords(startSize: CloudSizeId, catalog: CloudCatalog, words: CloudUnitWords | null): string | null {
  const steps = CLOUD_AUTO_SIZE_STEPS.slice(Math.max(0, CLOUD_AUTO_SIZE_STEPS.findIndex((step) => step.from === startSize)));
  if (steps[0]?.from !== startSize) return null;
  const said = steps.map((step) => {
    const size = cloudKnownSize(catalog, step.to);
    const name = isCloudTierId(step.to) ? size?.label ?? step.toLabel : `a ${step.toLabel} computer`;
    return { step, name: `${name} (it ${size && words ? cloudTierRateLabel(size, words) : "uses more credits"})` };
  });
  const [first, ...later] = said;
  return `If this repository's setup needs more than ${first!.step.fromMemoryGb} GB, ${BRAND.NAME} uses ${first!.name} instead${later.map(({ step, name }) => `, or ${name} if it needs more than ${step.fromMemoryGb} GB`).join("")}`;
}

/** The same steps, short, for the account's one question; null when the size stays. */
function moveUpNote(startSize: CloudSizeId, catalog: CloudCatalog, words: CloudUnitWords): string | null {
  const at = CLOUD_AUTO_SIZE_STEPS.findIndex((step) => step.from === startSize);
  if (at < 0) return null;
  const sizes = CLOUD_AUTO_SIZE_STEPS.slice(at).map((step) => {
    const size = cloudKnownSize(catalog, step.to);
    return `${size ? cloudSizeShortLabel(size) : step.toLabel} (${size ? cloudTierPriceText(size, words) : "more credits"})`;
  });
  return `If the setup needs more memory, ${BRAND.NAME} moves it up to ${sizes.join(" or ")}.`;
}

/**
 * A chat an Auto or full-auto chat starts on DAEX Cloud with no access mode
 * named runs at that level too, as its subagent here would. The default asks before each
 * command: nobody watches that computer, so it slept at its first prompt.
 */
function withCallerAccess(
  create: ChatLaunchChatArgs["create"],
  callerLevel: PermissionLevel | null,
): ChatLaunchChatArgs["create"] {
  if (!callerLevel) return create;
  const named = SESSION_PERMISSION_FIELDS.some((field) => create[field] != null);
  if (!named && (callerLevel === "full-auto" || callerLevel === "auto")) {
    return { ...create, permissionMode: callerLevel, ...permissionFieldsForLevel(create.provider, callerLevel) };
  }
  // A detached helper has no parent grant on the new computer. Apply the same
  // ceiling here, including the native fields that override the generic mode.
  const clamp = permissionCeilingClamp(create, callerLevel);
  const mode = clampGenericPermissionMode(create.permissionMode, callerLevel);
  return { ...create, ...(mode ? { permissionMode: mode } : {}), ...clamp?.patch };
}

function withCallerCliAccess(
  provider: ChatLaunchArgs["provider"],
  cli: NonNullable<ChatLaunchArgs["cli"]>,
  level: PermissionLevel | null,
  caller: string | null,
): NonNullable<ChatLaunchArgs["cli"]> {
  if (!level || !isLaunchProfile(provider) || provider === "shell") return cli;
  const child = caller && !cli.noParent && cli.orchestrationParentSessionId === caller && cli.spawnKind !== "peer";
  const inherited = child && (level === "auto" || level === "full-auto")
    && !cli.droidPermissionMode && !cli.musePermissionMode && !cli.devinPermissionMode ? level : "default";
  const mode = clampGenericPermissionMode(cli.permissionMode ?? inherited, level) ?? "default";
  return { ...cli, permissionMode: clampLaunchProfilePermissionMode(provider, mode), ...clampCliNativePermissionModes(cli, level) };
}

/**
 * Normalizes any explicit `workGroup`, strips CLI lineage control flags
 * (`noParent`), and holds `lead` to what its caller may ask for (an agent's
 * plain one, none from an automation) in a cloud launch's `chat.create`
 * payload before storage.
 */
function readCloudLaunchCreateWorkGroup(
  rawCreate: ChatLaunchChatArgs["create"],
  options: { leadBy: "person" | "agent" | "automation" },
): {
  create: ChatLaunchChatArgs["create"];
  noParent: boolean;
  /** The caller's choice: a group, `null` for ungrouped, `undefined` to inherit. */
  requestedWorkGroup: SessionWorkGroup | null | undefined;
} {
  const {
    noParent: rawNoParent,
    workGroup: rawWorkGroup,
    ...rest
  } = rawCreate as ChatLaunchChatArgs["create"] & { noParent?: unknown };
  const requestedWorkGroup = readRequestedWorkGroup(rawWorkGroup);
  const baseCreate: ChatLaunchChatArgs["create"] = options.leadBy === "person"
    ? rest
    : options.leadBy === "agent" ? withAgentMadeLead(rest) : withoutLeadConfig(rest);
  return {
    create: {
      ...baseCreate,
      ...(requestedWorkGroup ? { workGroup: requestedWorkGroup } : {}),
    },
    noParent: rawNoParent === true,
    requestedWorkGroup,
  };
}

// Serializes planWorkGroup -> host.start -> setParentWorkGroup per account+chat
// across rebuilt action bundles so parallel cloud launches from an ungrouped
// parent never split into two groups.
const workGroupLaunchQueues = new Map<string, Promise<void>>();
async function serializeWorkGroupLaunch<T>(queueKey: string, fn: () => Promise<T>): Promise<T> {
  const previous = workGroupLaunchQueues.get(queueKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => gate, () => gate);
  workGroupLaunchQueues.set(queueKey, tail);
  await previous.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (workGroupLaunchQueues.get(queueKey) === tail) {
      workGroupLaunchQueues.delete(queueKey);
    }
  }
}

export function buildCloudAgentActionsBundle(deps: CloudAgentActionDeps) {
  const logger = deps.logger ?? {};

  const readMachines = async (): Promise<CloudMachinesResult> => {
    const result = await deps.machines.list();
    if (result.state === "not_connected") throw new AdeExpectedError(result.message ?? `${BRAND.CLOUD_NAME} isn't available on this account yet.`, "user");
    if (result.state !== "ok") throw new Error(result.message ?? `${BRAND.NAME} couldn't read your ${BRAND.CLOUD_NAME} machines.`);
    return result;
  };

  /** A box by its the provider id, ADE machine key, or name. */
  const resolveMachine = async (selector: string | null): Promise<{ box: CloudMachine; all: CloudMachinesResult }> => {
    if (!selector) throw new AdeExpectedError(`Name the machine: its name or ${BRAND.CLOUD_NAME} id (daex cloud list).`, "user");
    const all = await readMachines();
    const wanted = selector.toLowerCase();
    const matches = all.machines.filter((box) =>
      box.instanceId === selector || box.machineKey === selector || (box.name ?? "").toLowerCase() === wanted);
    if (!matches.length) throw new AdeExpectedError(`No ${BRAND.CLOUD_NAME} machine is called "${selector}". daex cloud list shows them.`, "user");
    if (matches.length > 1) {
      throw new AdeExpectedError(`"${selector}" names ${matches.length} machines: ${matches.map((box) => box.instanceId).join(", ")}. Pass the id.`, "user");
    }
    return { box: matches[0]!, all };
  };

  /** Plan and hours; null when they can't be read. */
  const readAccount = (): Promise<CloudAccountState | null> => deps.machines.account().catch((error: unknown) => {
    logger.warn?.("cloud.account_read_failed", { error: getErrorMessage(error) });
    return null;
  });

  /**
   * Refuses before a card goes up for something the server would only refuse.
   * `shape`: the size the work ends on; a Small one never uses hours, so it
   * goes on at 0 hours (Pricing v2).
   */
  const hoursCheck = async (target?: { kind: CloudMachineKind; shape: CloudShapeId | null }): Promise<CloudAccountState | null> => {
    const account = await readAccount();
    const free = target?.shape ? cloudHoursRate(target.kind, target.shape, cloudCatalogOf(account)) === 0 : false;
    if (cloudOutOfHours(account) && !free) throw new AdeExpectedError(CLOUD_OUT_OF_HOURS_MESSAGE, "user");
    return account;
  };

  /**
   * Outside agents (ADE MCP) may start ADE Cloud work on paid plans only
   * (Pricing v2). An early answer from the account as last read, with the
   * server's own sentence; the server refuses anyway
   * (`outside_agent_free_plan`) and its sentence reaches the agent the same
   * way. Reads (`ade cloud status`, lists, follows) never come here.
   */
  const outsideAgentCheck = async (approval: CloudApproval, known?: CloudAccountState | null): Promise<void> => {
    if (approval.by !== "agent" || approval.viaAdeMcp !== true) return;
    const account = known !== undefined ? known : await readAccount();
    if (!cloudOutsideAgentsAllowed(account)) throw new CloudDeclined(CLOUD_OUTSIDE_AGENT_FREE_MESSAGE);
  };

  /**
   * For what adds a computer (a new lane, a make, a copy): refuses before any
   * card and any spend when the account is out of hours, uses all its
   * computers or has a full disk, with the sentence `cloud.status` and the
   * composer show. An account it couldn't read goes on: the server decides,
   * and an unattended agent is still refused for unknown hours in `approve()`.
   */
  const newComputerCheck = async (sizeId: string | null = null, os: "mac" | null = null, personMessage = false): Promise<CloudAccountState | null> => {
    const account = await readAccount();
    const block = cloudLaneStartBlock(account, { newLane: true, sizeId, os, personMessage });
    if (block) throw new AdeExpectedError(block.message, "user");
    return account;
  };

  /** A retry's account check: the hours only, as its replacement's disk is checked by the server once the failed computer is gone. */
  const retryCheck = async (sizeId: string | null = null, os: "mac" | null = null, personMessage = false): Promise<CloudAccountState | null> => {
    const account = await readAccount();
    const block = cloudLaneStartBlock(account, { newLane: false, sizeId, os, personMessage });
    if (block) throw new AdeExpectedError(block.message, "user");
    return account;
  };

  /**
   * The person's saved default lane size. Small when nothing is saved (the
   * app's default); null when it can't be read, or names a size this ADE
   * doesn't know (a newer ADE's).
   */
  const readDefaultTier = (): CloudSizeId | null => {
    if (!deps.savedDefaultTier) return null;
    try {
      const saved = deps.savedDefaultTier();
      if (saved === undefined) return "small";
      return cloudSizeIdOf(saved);
    } catch (error) {
      logger.warn?.("cloud.default_tier_read_failed", { error: getErrorMessage(error) });
      return null;
    }
  };

  /** The signed-in account. Read per call: it can change under a kept bundle. */
  const accountNow = (): string => deps.accountScope?.() ?? "";
  /** That account's one question about its Linux computers. */
  const cloudUse = (scope = accountNow()) => cloudUseQuestionOf(scope, deps.answers ?? null, logger);
  /** Reads that account's rules, and never another's: the person may have signed in to another one meanwhile. */
  const readFor = (scope: string) => (): Promise<CloudAlwaysAllow> => deps.alwaysAllow.read(scope);

  /** Saves a change to that account's always-allow rules, once more (from the newer list) when another device saved first. False when it couldn't. */
  const saveAlwaysAllow = async (scope: string, build: (current: CloudAlwaysAllow) => CloudAlwaysAllowChange | null): Promise<boolean> => {
    const attempt = async (): Promise<void> => {
      const value = await deps.alwaysAllow.update((current) => {
        // Never overwrite the account's rules from this computer's own old copy.
        if (current.fallback === true) throw new Error("Could not read the always-allow rules from your account.");
        return build(current);
      }, scope);
      cloudUse(scope).noteAccount(value);
    };
    try {
      await attempt();
      return true;
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "limits_changed") {
        try {
          await attempt();
          return true;
        } catch (retryError) {
          logger.warn?.("cloud.always_allow_save_retry_failed", { error: getErrorMessage(retryError) });
          return false;
        }
      }
      logger.warn?.("cloud.always_allow_save_failed", { error: getErrorMessage(error) });
      return false;
    }
  };

  /**
   * Keeps the person's own click on the one question: "Yes, when they need it"
   * or "No, only my computers". A yes to a card from before the account's last
   * "no" (`lastNoAt`: what that card saw) is not saved, on the first try or the second.
   */
  const saveCloudUse = (scope: string) => async (answer: "yes" | "no", lastNoAt: number | null): Promise<CloudUseSaved> => {
    let newer: CloudUseNewer | null = null;
    const saved = await saveAlwaysAllow(scope, (current) => {
      newer = answer === "yes" ? cloudUseNewerThan(current, lastNoAt) : null;
      if (newer) return null;
      const next = withCloudAgentUseAnswer(current, answer, Date.now());
      // Mac and iPhone rules alone fill the list: a yes has no room, and none of them goes for it.
      if (next.alwaysAllow.length > CLOUD_ALWAYS_ALLOW_MAX_RULES) throw new AdeExpectedError(CLOUD_ALWAYS_ALLOW_FULL_SENTENCE, "user");
      return next;
    });
    if (saved && newer) return { newer };
    captureCloudLaneAnalytics(deps.analytics, "api", "cloud_agent_use", !saved ? "failed" : answer === "yes" ? "completed" : "denied");
    return saved ? "saved" : "failed";
  };

  /**
   * Asks the account's one question for this start, or joins the open one.
   * Resolves with the size the person changed it to (null: as asked); throws
   * `CloudDeclined` with what the agent does instead: the question is open,
   * the person said no, or they closed it.
   */
  const askCloudUse = async (
    card: { title: string; confirm: string; laneStart?: CloudLaneStartAsk },
    asker: { chatSessionId: string; approvals: CloudChatApprovals; caller: CloudCallerIdentity },
    saved: CloudAlwaysAllow | null,
    scope: string,
    notice: (message: string) => void,
    tagged: () => boolean,
  ): Promise<CloudSizeId | null> => {
    const { chatSessionId, approvals, caller } = asker;
    const laneStart = card.laneStart!;
    const question = cloudUse(scope);
    const task = laneStart.task?.trim() || null;
    const key = cloudUseKeyOf(card);
    const lastNoAt = cloudLinuxLastNoAt(saved);
    // Only what the account itself says now lets a start go.
    const confirmed = saved != null && saved.fallback !== true;
    if (!confirmed && question.hasOnce(chatSessionId, key, lastNoAt)) throw new CloudDeclined(`${card.title}: ${CLOUD_USE_UNCHECKED_MESSAGE}`);
    const account = laneStart.account ?? null;
    if (!account) throw new CloudDeclined(`${card.title}: ${PRICES_UNREADABLE_MESSAGE}`);
    const words = cloudUnitWords(account);
    const sizes = laneStart.sizeId
      ? cloudTiers(cloudCatalogOf(account))
        .filter((size) => size.id === laneStart.sizeId || !cloudLaneStartBlock(account, { newLane: false, sizeId: size.id }))
        .map((size) => ({ id: size.id, label: cloudSizeShortLabel(size), specs: cloudSizeSpecs(size), rate: cloudTierPriceText(size, words) }))
      : [];
    const priceOf = (id: string): string | null => sizes.find((size) => size.id === id)?.rate ?? null;
    /** The start's price and the bigger sizes it may move up to by itself. A wake or a retry names no size: every price then. */
    const costIn = (state: CloudAccountState, size: string | null): string => {
      const id = size ?? laneStart.sizeId;
      const catalog = cloudCatalogOf(state);
      const unit = cloudUnitWords(state);
      return JSON.stringify([
        cloudAllSizes(catalog).filter((entry) => !id || entry.id === id).map((entry) => [entry.id, cloudTierPriceText(entry, unit)]),
        !size && laneStart.sizeId && laneStart.sizeNote ? moveUpNote(laneStart.sizeId, catalog, unit) : null,
      ]);
    };
    const own = confirmed ? question.claim(chatSessionId, key, lastNoAt, priceOf) : null;
    if (own?.once) return cloudSizeIdOf(own.size);
    const post = ({ root, signal }: { root: string; signal: AbortSignal }) => approvals.requestChatInput({
      chatSessionId: root,
      title: CLOUD_USE_QUESTION,
      body: laneStart.specsLine,
      blocking: false,
      signal,
      allowsFreeform: false,
      // Only the person answers: an agent's `chat.respondToInput` is refused.
      providerMetadata: {
        [ADE_CLOUD_APPROVAL_METADATA_KEY]: true,
        [CLOUD_LANE_APPROVAL_METADATA_KEY]: {
          v: 1,
          os: "linux",
          question: CLOUD_USE_QUESTION,
          specsLine: laneStart.specsLine,
          ...(laneStart.detailLine ? { detailLine: laneStart.detailLine } : {}),
          confirmLabel: CLOUD_USE_ONCE,
          alwaysAllowOptions: [{ value: "always_all", label: CLOUD_USE_YES }],
          alwaysAllowNote: "Covers Linux computers. Macs and iPhones ask on their own.",
          agentUse: {
            askerChatId: chatSessionId,
            startKey: key,
            account: cloudUseAccountMark(scope),
            lastNoAt,
            ...(root !== chatSessionId ? { askerName: caller.label } : {}),
            why: laneStart.why?.trim() || null,
            task,
            creditsLeft: `${words.milli(cloudHoursLeftMilli(account))} left`,
            sizes,
            size: laneStart.sizeId ?? null,
            sizeNote: laneStart.sizeNote ?? null,
          },
        } satisfies CloudLaneApprovalCardMetadata,
      },
      questions: [
        {
          id: CLOUD_LANE_APPROVAL_QUESTION_ID,
          header: BRAND.CLOUD_NAME,
          question: CLOUD_USE_QUESTION,
          impact: laneStart.specsLine,
          allowsFreeform: false,
          options: [
            { label: CLOUD_USE_YES, value: "always_all", recommended: true },
            { label: CLOUD_USE_ONCE, value: "yes" },
            { label: CLOUD_USE_NO, value: CLOUD_USE_NO_VALUE },
          ],
        },
        ...(sizes.length > 1
          ? [{
              id: CLOUD_USE_SIZE_QUESTION_ID,
              header: "Size",
              question: "Size",
              allowsFreeform: false,
              options: sizes.map((size) => ({ label: size.label, value: size.id, description: size.rate, recommended: size.id === laneStart.sizeId })),
            }]
          : []),
      ],
    });
    let outcome: Awaited<ReturnType<typeof question.ask>>;
    try {
      outcome = await pauseAdeToolDeadline(() => question.ask({
        chatSessionId,
        key,
        chats: approvals.cloudUse ?? NO_CLOUD_USE_CHATS,
        current: saved,
        read: readFor(scope),
        sameAccount: () => accountNow() === scope,
        tagged,
        save: async (answer, seen) => {
          const kept = await saveCloudUse(scope)(answer, seen);
          if (kept === "failed") notice(`${BRAND.NAME} couldn't save your answer to your account, so it counts for this start only. You can set it in Settings › ${BRAND.CLOUD_NAME}.`);
          else if (kept !== "saved") notice(`You answered this somewhere else, and ${BRAND.NAME} kept that answer. You can change it in Settings › ${BRAND.CLOUD_NAME}.`);
          return kept;
        },
        post,
        size: laneStart.sizeId ?? null,
        priceOf,
        samePrice: async (size) => {
          const state = await readAccount();
          return state && costIn(state, size) === costIn(account, size);
        },
      }));
    } catch (error) {
      // The chat lives on another DAEX on this computer, or is gone: there is no card to show.
      throw new CloudDeclined(`${card.title}: ${BRAND.NAME} couldn't ask in this chat (${getErrorMessage(error)}), so nothing was done.`);
    }
    if (outcome.state === "go") return cloudSizeIdOf(outcome.size);
    throw new CloudDeclined(`${card.title}: ${outcome.message}`, { saidNo: outcome.state === "no" });
  };

  type ApprovalCard = {
      /**
       * `person_only`: what unattended agents may not decide alone (clearing
       * a computer's caches); only a person answers it.
       */
      action: "spend" | "delete" | "person_only";
      /** What it does, for notices and errors ("Delete lane "Stall Repro""). */
      title: string;
      /** The card's short question ("Delete Stall Repro?"); `title?` when unset. */
      question?: string;
      /**
       * The line under the question: what goes or what it costs. A function
       * is read only when a card is really posted: a lane delete's work
       * check, which may wake an asleep computer, never runs for a caller ADE
       * refuses or answers alone.
       */
      body: string | (() => Promise<string>);
      confirm: string;
      /** One line under the yes: what it does. */
      confirmDetail?: string;
      madeByThisChat?: boolean;
      /** Starts a new machine: the person's yes or their always-allow rule, except for an automation. */
      newMachine?: boolean;
      /** Changes a computer's size (resize): only the person decides it, never an agent nobody watches. */
      tierChange?: boolean;
      /** Where the person can do it instead, when the caller has no chat to ask in. */
      personPlace?: string;
      /** False: it uses no hours (a Small lane), so the hours check doesn't apply. */
      usesHours?: false;
      /**
       * Starts or wakes a DAEX Cloud Mac: only the person's yes, a saved `mac`
       * always-allow rule or an automation does. A full-auto chat shows them the card;
       * terminal CLI / DAEX MCP show a native out-of-chat card when an
       * approver is available, else refuse.
       */
      macStart?: boolean;
      /**
       * Starts a DAEX Cloud iPhone (5 credits/min, same as a Mac): only the
       * person's yes, a saved `iphone` always-allow rule or an automation
       * starts one. A full-auto chat or scout shows the card; a DAEX MCP app
       * is refused.
       */
      phoneStart?: boolean;
      /**
       * A second yes on the card (a lane delete's "Keep for later"): the
       * person picks it instead of `confirm`, and the answer's `choice` says
       * so. Never picked for a caller nobody watches: that one gets `confirm`.
       */
      alternative?: { label: string; detail?: string };
      /**
       * Starting a lane computer (`lane_launch` / `lane_start`): checks saved
       * account-wide always-allow rules and, when asking on a card, offers
       * one-click always-allow choices beside the one-time start.
       */
      laneStart?: CloudLaneStartAsk;
      /** Cloud lane launch id, surfaced on out-of-chat approval cards when present. */
      launchId?: string | null;
      /**
       * It starts for one kind of device work: a chat's person answers "Where
       * should iPhone work run?" instead of this card, and their pick covers
       * every later start (`services/devicePicks`).
       */
      deviceWork?: CloudDeviceWork | null;
      /** The computer runs already, with the person's yes to it: only where `deviceWork` runs is still theirs to say. */
      running?: boolean;
      /** What it starts, for a `@cloud:` tag the person typed (`cloudRunnerMentionApproval.ts`). */
      tagTarget?: CloudTagTarget;
  };
  type Approved = {
    maker: CloudAgentMaker | null;
    choice: "confirm" | "alternative";
    /** The person picked another size on the card. */
    size?: CloudSizeId | null;
  };

  /**
   * Asks before spending or deleting. Resolves when it may go ahead, with who
   * makes a new machine, which yes the person picked, and the account it is
   * for: every read, save and start of one approval is that account's. Throws
   * `CloudDeclined` (with why) when not.
   */
  const approve = async (approval: CloudApproval, card: ApprovalCard, stillWanted?: () => void): Promise<Approved & { account: string }> => {
    stillWanted?.();
    const account = accountNow();
    const approved = await decide(approval, card, account, stillWanted);
    if (accountNow() !== account) throw new CloudDeclined(`${card.title}: another ${BRAND.NAME} account signed in while this waited, so nothing was done.`);
    return { ...approved, account };
  };

  const decide = async (approval: CloudApproval, card: ApprovalCard, scope: string, stillWanted?: () => void): Promise<Approved> => {
    const noChatToAsk = () => new CloudDeclined(`${card.title} uses credits or deletes something, so it needs your yes, and ${BRAND.NAME} has no chat to ask you in. ${card.personPlace ?? "Run it from a DAEX chat, or do it in DAEX: Settings › DAEX Cloud, the lane's row."}`);
    /** `lastNoAt`: the account's last "no" when the card opened. A Linux rule is not saved after another one. */
    const saveAlwaysAllowRule = async (rule: CloudAgentAlwaysAllowRule, lastNoAt: number | null): Promise<"saved" | "full" | "failed" | "changed"> => {
      let outcome: "saved" | "full" | "changed" = "saved";
      const saved = await saveAlwaysAllow(scope, (current) => {
        stillWanted?.();
        const existing = normalizeCloudAlwaysAllowRules(current.alwaysAllow);
        outcome = rule.os === "linux" && cloudLinuxLastNoAt(current) !== lastNoAt
          ? "changed"
          : existing.length >= CLOUD_ALWAYS_ALLOW_MAX_RULES && !existing.some((entry) => entry.id === rule.id) ? "full" : "saved";
        return outcome === "saved" ? { alwaysAllow: [...existing, rule], linuxLastNoAt: lastNoAt } : null;
      });
      // A start stopped meanwhile saves no rule: its own reason is the error.
      stillWanted?.();
      return saved ? outcome : "failed";
    };
    if (approval.by === "person") return { maker: null, choice: "confirm" };
    const chatSessionId = approval.chatSessionId;
    // An app on ADE MCP has no chat to ask in: it can raise a native
    // out-of-chat approval card when a person's yes is required.
    const viaAdeMcp = approval.viaAdeMcp === true;
    // A rule's own step or lane: the person said yes when they saved the rule.
    const automationRun = !viaAdeMcp && approval.automation === true;
    // A signed-in local terminal CLI call with no DAEX chat: stamped
    // explicitly by the host only for non-agent, non-MCP local CLI callers.
    // Unverified/read-only MCP callers and chatless agent shells leave `viaCli`
    // unset and stay fail-closed refused.
    const viaCli = !viaAdeMcp && !automationRun && !chatSessionId && approval.viaCli === true;
    const externalCaller = viaCli || viaAdeMcp;
    const hasExternalApprover = externalCaller && deps.externalApprovals?.isAvailable() === true;
    if (!externalCaller && !automationRun && (!chatSessionId || !deps.approvals)) {
      throw noChatToAsk();
    }
    const approvals = deps.approvals;
    const notice = (message: string) => {
      stillWanted?.();
      if (chatSessionId && approvals) approvals.notice(chatSessionId, message);
      else logger.info?.("cloud.unattended_answer", { message });
    };
    const level = !externalCaller && chatSessionId && approvals ? await approvals.permissionLevel(chatSessionId) : null;
    const automation = automationRun || (!externalCaller && chatSessionId && approvals
      ? await approvals.isAutomationRun(chatSessionId).catch((error: unknown) => {
          logger.warn?.("cloud.automation_run_read_failed", { chatSessionId, error: getErrorMessage(error) });
          return false;
        })
      : false);
    // Written on a new machine: who made it, so its chat may delete it later.
    const maker: CloudAgentMaker = viaAdeMcp ? "mcp" : automation ? "automation"
      : chatSessionId && await approvals?.isTrackedCli?.(chatSessionId) ? "cli" : "chat";
    if (level === "plan") {
      notice(`${BRAND.NAME} said no to "${card.title}" for this chat: plan mode changes nothing.`);
      throw new CloudDeclined(`${card.title}: declined, because this chat is in plan mode.`);
    }
    const work = card.deviceWork ?? null;
    const picks = work && chatSessionId && approvals && !externalCaller && !automation ? await deps.devicePicks?.(chatSessionId) ?? null : null;
    // Already running means no new price, but a saved pick may be
    // suspended by a later refusal. Check it before reusing this runner.
    if (card.running && (!work || !picks || picks.resolve({ kind: work.kind, chatSessionId, laneId: null })?.place === work.place)) {
      if (work && picks) {
        stillWanted?.();
        await pauseAdeToolDeadline(() => picks.authorize({
          kind: work.kind, chatSessionId, laneId: null, target: work.place, why: work.why ?? null, paid: false,
        }));
      }
      return { maker, choice: "confirm" };
    }
    const laneStart = card.laneStart ?? null;
    // Saved always-allow rules. Chats and scouts match agent, project and all
    // rules; the terminal CLI matches project and all rules. An outside DAEX
    // MCP app never matches one, and an automation needs none.
    const canUseAlwaysAllow = laneStart != null && !viaAdeMcp && !automation
      && (viaCli || Boolean(chatSessionId && approvals));
    const callerIdentity: CloudCallerIdentity | null = canUseAlwaysAllow && !viaCli && chatSessionId && approvals
      ? (await approvals.callerIdentity?.(chatSessionId).catch((error: unknown) => {
          logger.warn?.("cloud.caller_identity_read_failed", { chatSessionId, error: getErrorMessage(error) });
          return null;
        })) ?? { kind: "chat", id: chatSessionId, label: null }
      : null;
    // The person's "no" to agents on Linux computers holds for an outside app too; a rule or this chat's own card never counts for one.
    const saved = canUseAlwaysAllow || (viaAdeMcp && laneStart?.os === "linux")
      ? await deps.alwaysAllow.read(scope).catch((error: unknown) => {
          logger.warn?.("cloud.always_allow_read_failed", { error: getErrorMessage(error) });
          return null;
        })
      : null;
    // A Mac from the terminal always asks. Rules this ADE couldn't read from the account don't count.
    const normalizedProjectOrigin = laneStart?.projectOrigin ? normalizeGitRemoteIdentity(laneStart.projectOrigin) : null;
    const ruleIn = (value: CloudAlwaysAllow | null) => (laneStart && canUseAlwaysAllow && value && value.fallback !== true && !(viaCli && card.macStart)
      ? findMatchingCloudAlwaysAllow(activeCloudAlwaysAllowRules(value), {
          os: laneStart.os,
          callerKind: callerIdentity?.kind ?? "chat",
          callerId: callerIdentity?.id ?? "",
          projectOrigin: laneStart.projectOrigin,
          ...(normalizedProjectOrigin ? { projectAliases: deps.repositoryAddresses?.(normalizedProjectOrigin) } : {}),
        })
      : null);
    const matchedAlwaysAllow = ruleIn(saved);
    let current = saved;
    // An agent's start of a Linux computer: the account's one question covers it (`cloudUseQuestion.ts`).
    const oneQuestion = laneStart?.os === "linux" && callerIdentity && chatSessionId && approvals ? { chatSessionId, approvals, caller: callerIdentity } : null;
    const useQuestion = cloudUse(scope);
    useQuestion.noteAccount(saved);
    // The person tagged this computer in their own message: that is their yes, unless they said no since.
    // A "no" the account couldn't tell about counts as one: then the one question decides.
    const noSince = (value: CloudAlwaysAllow | null, since: number): boolean =>
      card.tagTarget?.os === "linux" && (!value || value.fallback === true || (cloudLinuxLastNoAt(value) ?? -1) >= since);
    const tagChats = !matchedAlwaysAllow && card.action === "spend" && card.tagTarget && chatSessionId && approvals && !externalCaller && !automation
      ? [chatSessionId, await (approvals.cloudUse ?? NO_CLOUD_USE_CHATS).rootOf(chatSessionId)]
      : null;
    const findTag = () => (tagChats && card.tagTarget && !noSince(saved, Infinity)
      ? takeCloudTagGrant({
          chatSessionIds: tagChats,
          target: card.tagTarget,
          account: scope,
          defaultShape: cloudShapeOfSizeId(readDefaultTier() ?? "small"),
          after: card.tagTarget.os === "linux" ? cloudLinuxLastNoAt(saved) : null,
          newMac: card.macStart && card.newMachine ? card.launchId ?? randomUUID() : null,
        })
      : null);
    const tag = findTag();
    const refusedAt = laneStart?.os === "linux" && !viaCli && !matchedAlwaysAllow && !tag ? normalizeCloudLinuxRefusedAt(saved?.linuxRefusedAt) : null;
    if (refusedAt != null) {
      // Where the person said this kind of device work runs is their own, narrower answer.
      const picked = work != null && picks?.resolve({ kind: work.kind, chatSessionId, laneId: null })?.place === work.place;
      const askedSince = oneQuestion != null
        && (useQuestion.hasOnce(oneQuestion.chatSessionId, cloudUseKeyOf(card), cloudLinuxLastNoAt(saved))
          || useQuestion.askedForCloudSince(await (oneQuestion.approvals.cloudUse ?? NO_CLOUD_USE_CHATS).rootOf(oneQuestion.chatSessionId), refusedAt));
      if (!picked && !askedSince) throw new CloudDeclined(`${card.title}: declined. ${CLOUD_USE_NO_MESSAGE}`, { saidNo: true });
    }
    // An outside app has no card to fall back on: a "no" that DAEX couldn't read must not become its yes.
    if (viaAdeMcp && laneStart?.os === "linux" && (!saved || saved.fallback === true)) throw new CloudDeclined(`${card.title}: ${CLOUD_USE_UNCHECKED_MESSAGE}`);
    if (work && picks) {
      stillWanted?.();
      await pauseAdeToolDeadline(() => picks.authorize({
        kind: work.kind,
        chatSessionId,
        laneId: null,
        target: work.place,
        why: work.why ?? null,
        // Its own card asks about the price (only when starting/waking); here a pick of another place stops it.
        ...(work.asksItself && !card.running ? { approved: true } : { paid: !card.running }),
        alwaysAllowed: async () => (matchedAlwaysAllow != null || tag != null) && cloudUnattendedHoursBlock(await readAccount()) === null,
      }));
      if (card.running || !work.asksItself) return { maker, choice: "confirm" };
      // That question can wait for minutes: the rule must still stand.
      if (laneStart) current = await deps.alwaysAllow.read(scope).catch(() => null);
      if ((matchedAlwaysAllow && !ruleIn(current)) || (tag && noSince(current, tag.grantedAt))) {
        throw new CloudDeclined(`${card.title}: ${CLOUD_USE_UNCHECKED_MESSAGE}`);
      }
    }
    if (oneQuestion && !matchedAlwaysAllow && !tag) return { maker, choice: "confirm", size: await askCloudUse(card, oneQuestion, current, scope, notice, () => findTag() != null) };
    // Agents that act without a card for what doesn't need the person: a
    // full-auto chat, an automation, the terminal CLI, an outside app.
    const actsAlone = externalCaller || automation || level === "full-auto";
    let limitNotice: string | null = null;
    if (matchedAlwaysAllow || tag || actsAlone) {
      const where = viaAdeMcp
        ? `this app connected through ${BRAND.NAME} MCP`
        : viaCli
          ? `this ${BRAND.NAME} CLI call`
          : automation
            ? "this automation run"
            : "this full-auto chat";
      const personPresent = (!externalCaller && !automation && Boolean(chatSessionId && approvals)) || hasExternalApprover;
      const costs = card.action === "spend" || card.newMachine === true;
      // An outside agent on the Free plan starts no ADE Cloud work: checked before any card.
      if (viaAdeMcp && costs) {
        try {
          await outsideAgentCheck(approval);
        } catch (error) {
          notice(`${BRAND.NAME} said no to "${card.title}" in ${where}: ${CLOUD_OUTSIDE_AGENT_FREE_MESSAGE}`);
          throw error;
        }
      }
      // What only the person decides: [the line in the chat, what the agent reads]. Null: it may go ahead.
      const personDecides = ((): [string, string] | null => {
        if (matchedAlwaysAllow || tag) return null;
        if (card.action === "person_only") return ["only you can decide it.", `Only the person can decide it (Settings › ${BRAND.CLOUD_NAME}).`];
        // An automation never stops to ask: credits and the plan's computers are its caps.
        if (automation && (card.newMachine || card.macStart || card.phoneStart)) return null;
        if (card.macStart) return ["only you can start a Mac.", `A ${CLOUD_MAC_NAME} starts only with the person's yes. Start the lane on Linux, or ask them to start it on a Mac.`];
        if (card.phoneStart) return [`only you can start the ${BRAND.CLOUD_NAME} iPhone.`, `A ${BRAND.CLOUD_NAME} iPhone starts only with the person's yes.`];
        if (card.tierChange) return ["only you can change a computer's size.", 'Only the person can change a computer\'s size. From a chat, ask them with daex cloud resize --request --size <size> --reason "<why>".'];
        if (card.newMachine) return ["a new computer needs your yes.", `A new computer starts only with the person's yes. ${card.personPlace ?? CLOUD_LANE_PERSON_PLACE}`];
        if (card.action === "delete" && viaAdeMcp) return ["only you can delete a computer.", `A delete through ${BRAND.NAME} MCP always needs the person; ask them to delete it from its card in ${BRAND.NAME}.`];
        if (card.action === "delete" && !card.madeByThisChat) return ["nobody is here to approve deleting a machine this chat didn't make.", `Nobody is watching ${where} to approve deleting a machine it didn't make; ask the person to delete it from its card.`];
        return null;
      })();
      const refuse = (line: string, reason = line): never => {
        notice(`${BRAND.NAME} said no to "${card.title}" in ${where}: ${line}`);
        throw new CloudDeclined(`${card.title}: declined. ${reason}`);
      };
      if (personDecides) {
        if (!personPresent) refuse(...personDecides);
      } else {
        const blocked = costs && card.usesHours !== false ? cloudUnattendedHoursBlock(await readAccount()) : null;
        if (blocked === "out_of_hours") refuse(CLOUD_OUT_OF_HOURS_MESSAGE);
        if (!blocked) {
          if (matchedAlwaysAllow) {
            const rule = describeCloudAlwaysAllowRule(matchedAlwaysAllow);
            // The person's own saved yes, named as theirs: what ran, which rule, and where to change it.
            notice(`${card.title}: done using your standing approval (${rule.title} · ${rule.osLabel}), so ${BRAND.NAME} didn't ask.${card.usesHours === false ? "" : " It uses credits while it runs."} Change it in Settings › ${BRAND.CLOUD_NAME}.`);
          } else if (tag) {
            notice(`${card.title}: you tagged ${tag.token}, so ${BRAND.NAME} didn't ask.${card.usesHours === false ? "" : " It uses credits while it runs."}`);
          } else {
            notice(`${BRAND.NAME} approved "${card.title}" for ${where}.`);
          }
          // A yes that came after this command had ended may have named another size for it.
          const size = oneQuestion && matchedAlwaysAllow ? cloudSizeIdOf(useQuestion.claim(oneQuestion.chatSessionId, cloudUseKeyOf(card), cloudLinuxLastNoAt(saved), () => null)?.size) : null;
          return { maker, choice: "confirm", size };
        }
        // Credits it couldn't read: a person may still decide; with nobody here it is a no.
        if (!personPresent) refuse(CLOUD_HOURS_UNKNOWN_MESSAGE);
        limitNotice = `${BRAND.NAME} couldn't verify your ${BRAND.CLOUD_NAME} credits right now, so it asked first.`;
      }
    }
    const externalApprovals = hasExternalApprover ? deps.externalApprovals ?? null : null;
    if ((!chatSessionId || !approvals) && !externalApprovals) {
      throw noChatToAsk();
    }
    const body = typeof card.body === "function" ? await card.body() : card.body;
    stillWanted?.();
    const question = card.question?.trim() || `${card.title}?`;
    const projectLabel = shortCloudProjectLabel(normalizedProjectOrigin);
    const alwaysAllowOptions: CloudLaneApprovalAlwaysOption[] = laneStart && canUseAlwaysAllow && !matchedAlwaysAllow
      // Under the person's "no" no Linux rule counts: this card says yes to one start.
      && !(laneStart.os === "linux" && saved?.linuxRefusedAt != null)
      ? [
          ...(callerIdentity
            ? [{
                value: "always_agent" as const,
                label: callerIdentity.kind === "scout"
                  ? (callerIdentity.label ? `Always allow ${callerIdentity.label}` : "Always allow this scout")
                  : "Always allow this chat",
                ...(callerIdentity.kind === "scout" ? { hint: "On all machines" } : {}),
              }]
            : []),
          ...(normalizedProjectOrigin && projectLabel
            ? [{
                value: "always_project" as const,
                label: `Always allow any agent in ${projectLabel}`,
                hint: "On all machines",
              }]
            : []),
          {
            value: "always_all" as const,
            label: `Always allow all agents in ${BRAND.NAME}`,
          },
        ]
      : [];
    const alwaysAllowNote = laneStart
      ? laneStart.os === "mac"
        ? `Covers ${CLOUD_MAC_NAME}s only${laneStart.account ? " (5 credits/min, 4 with ads)" : ""}.`
        : laneStart.os === "iphone"
          ? `Covers the ${BRAND.CLOUD_NAME} iPhone only${laneStart.account ? " (5 credits/min, 4 with ads)" : ""}.`
          : laneStart.macOffered
            ? "Covers Linux lanes only (Macs and iPhone still ask)."
            : "Covers Linux lanes only."
      : "";
    const alwaysAllowOsDesc = laneStart?.os === "mac"
      ? "Mac lanes"
      : laneStart?.os === "iphone"
        ? "Cloud iPhone"
        : "Linux lanes";
    const laneCardMetadata: CloudLaneApprovalCardMetadata | null = laneStart
      ? {
          v: 1,
          os: laneStart.os,
          question,
          specsLine: laneStart.specsLine,
          ...(laneStart.detailLine ? { detailLine: laneStart.detailLine } : {}),
          confirmLabel: card.confirm,
          ...(limitNotice ? { limitNotice } : {}),
          alwaysAllowOptions,
          alwaysAllowNote,
        }
      : null;
    const impactText = [limitNotice, body.trim()].filter(Boolean).join("\n");
    let response: Awaited<ReturnType<CloudChatApprovals["requestChatInput"]>>;
    if (chatSessionId && approvals) {
      try {
        response = await pauseAdeToolDeadline(() => approvals.requestChatInput({
          chatSessionId,
          title: card.title,
          body: impactText || body,
          timeoutMs: APPROVAL_TIMEOUT_MS,
          allowsFreeform: false,
          // Only the person answers: an agent's `chat.respondToInput` is refused.
          providerMetadata: {
            [ADE_CLOUD_APPROVAL_METADATA_KEY]: true,
            ...(laneCardMetadata ? { [CLOUD_LANE_APPROVAL_METADATA_KEY]: laneCardMetadata } : {}),
          },
          // The short question, the line on what it does under it, and one line
          // under each yes. Older apps that don't know `adeCloudLaneApproval`
          // still see the one-time start and Decline here.
          questions: [{
            id: CLOUD_LANE_APPROVAL_QUESTION_ID,
            header: BRAND.CLOUD_NAME,
            question,
            ...(impactText ? { impact: impactText } : {}),
            allowsFreeform: false,
            options: [
              {
                label: card.confirm,
                value: "yes",
                ...(card.confirmDetail ? { description: card.confirmDetail } : {}),
                ...(alwaysAllowOptions.length ? { recommended: true } : {}),
              },
              ...(card.alternative ? [{ label: card.alternative.label, value: "alternative", ...(card.alternative.detail ? { description: card.alternative.detail } : {}) }] : []),
              ...alwaysAllowOptions.map((option) => ({
                label: option.label,
                value: option.value,
                description: [option.hint, alwaysAllowOsDesc].filter(Boolean).join(" · "),
              })),
            ],
          }],
        }));
      } catch (error) {
        // The chat lives on another ADE on this computer, or is gone: there is no card to show.
        throw new CloudDeclined(`${card.title}: ${BRAND.NAME} couldn't ask in this chat (${getErrorMessage(error)}), so nothing was done.`);
      }
    } else {
      try {
        const external = await pauseAdeToolDeadline(() => externalApprovals!.requestApproval({
          caller: viaAdeMcp ? "mcp" : "cli",
          callerLabel: viaAdeMcp ? `${BRAND.NAME} MCP` : "Terminal CLI",
          title: card.title,
          question,
          body: impactText || body,
          confirmLabel: card.confirm,
          ...(card.confirmDetail ? { confirmDetail: card.confirmDetail } : {}),
          ...(card.alternative ? { alternative: card.alternative } : {}),
          laneCard: laneCardMetadata,
          launchId: card.launchId ?? null,
          timeoutMs: APPROVAL_TIMEOUT_MS,
        }));
        const choice = external.choice ?? (external.decision === "accept" ? "yes" : "");
        response = {
          decision: external.decision,
          answers: choice ? { [CLOUD_LANE_APPROVAL_QUESTION_ID]: [choice] } : {},
          ...(external.timedOut ? { timedOut: true } : {}),
          ...(external.byPerson !== undefined ? { byPerson: external.byPerson } : {}),
        };
      } catch (error) {
        throw new CloudDeclined(`${card.title}: ${BRAND.NAME} couldn't open the approval card (${getErrorMessage(error)}), so nothing was done.`);
      }
    }
    // A late answer must not grant future starts after this one was stopped.
    stillWanted?.();
    const answer = response.answers.decision?.[0] ?? "";
    // The person said yes to an agent's ask: still an agent's new machine.
    if (response.decision === "accept" && answer === "yes") return { maker, choice: "confirm" };
    if (response.decision === "accept" && laneStart && isCloudLaneApprovalAlwaysValue(answer)) {
      if (response.byPerson !== true) {
        throw new CloudDeclined(`${card.title}: only your own click in ${BRAND.NAME} can save an always-allow rule, so nothing was saved or started.`);
      }
      if (!alwaysAllowOptions.some((option) => option.value === answer)) {
        throw new CloudDeclined(`${card.title}: that always-allow option isn't available here.`);
      }
      let newRule: CloudAgentAlwaysAllowRule | null = null;
      const now = Date.now();
      if (answer === "always_agent" && callerIdentity) {
        newRule = {
          id: cloudAlwaysAllowRuleId({ scope: callerIdentity.kind, os: laneStart.os, target: callerIdentity.id }),
          scope: callerIdentity.kind,
          os: laneStart.os,
          target: callerIdentity.id,
          label: callerIdentity.label,
          createdAt: now,
        };
      } else if (answer === "always_project" && normalizedProjectOrigin) {
        newRule = {
          id: cloudAlwaysAllowRuleId({ scope: "project", os: laneStart.os, target: normalizedProjectOrigin }),
          scope: "project",
          os: laneStart.os,
          target: normalizedProjectOrigin,
          label: projectLabel,
          createdAt: now,
        };
      } else if (answer === "always_all") {
        newRule = {
          id: cloudAlwaysAllowRuleId({ scope: "all", os: laneStart.os, target: null }),
          scope: "all",
          os: laneStart.os,
          target: null,
          label: null,
          createdAt: now,
        };
      }
      if (newRule) {
        const saveResult = await saveAlwaysAllowRule(newRule, cloudLinuxLastNoAt(saved));
        if (saveResult === "changed") {
          throw new CloudDeclined(`${card.title}: the person's answer about ${BRAND.CLOUD_NAME} changed somewhere else while the card was open, so nothing was saved or started. Run the command again if it still helps.`);
        }
        const summary = describeCloudAlwaysAllowRule(newRule);
        if (saveResult === "saved") {
          notice(`${BRAND.NAME} saved: always allow ${summary.title.toLowerCase()} to start ${summary.osLabel.toLowerCase()}. Manage anytime in Settings › ${BRAND.CLOUD_NAME}.`);
        } else if (saveResult === "full") {
          notice(`Starting this lane once, but your always-allow list already has ${CLOUD_ALWAYS_ALLOW_MAX_RULES} rules. Remove one in Settings › ${BRAND.CLOUD_NAME} before adding another.`);
        } else {
          notice(`Starting this lane once, but ${BRAND.NAME} couldn't save your always-allow choice to your account right now. Check Settings › ${BRAND.CLOUD_NAME}.`);
        }
      }
      return { maker, choice: "confirm" };
    }
    if (response.decision === "accept" && answer === "alternative" && card.alternative) return { maker, choice: "alternative" };
    if (response.timedOut) throw new CloudDeclined(`${card.title}: nobody answered in 5 minutes, so nothing was done.`);
    // Closed with no answer: the chat's turn ended, or its computer stopped
    // or moved (a size change saves the work and stops the turns first). The
    // card leaves the chat, so the person reads why there, and the agent is
    // told it was not a no.
    if (response.decision === "cancel" || response.decision === "none") {
      const closed = `${card.title}: the card closed before the person answered (the turn stopped, or this computer restarted or moved), so nothing was done. Run the command again if it's still needed.`;
      if (chatSessionId && approvals) {
        approvals.notice(chatSessionId, `${BRAND.NAME} closed the card "${question}" before you answered (the turn stopped, or this lane's computer restarted or moved), so nothing was done.`);
        // The command's own answer may never reach the agent (its turn was the
        // one stopped), so its next turn starts with it too.
        try {
          await approvals.noteForNextTurn?.(chatSessionId, closed);
        } catch (noteError) {
          logger.warn?.("cloud.approval_closed_note_failed", { error: getErrorMessage(noteError) });
        }
      }
      throw new CloudDeclined(closed);
    }
    throw new CloudDeclined(`${card.title}: the person said no, so nothing was done.`, { saidNo: true });
  };

  /** Tracks verified terminal CLI / DAEX MCP starters by launch ID so polling returns `approvalUrl` only to its starter. */
  const externalLaunchStarters = new Map<string, "cli" | "mcp">();
  const rememberExternalLaunchStarter = (id: string | null | undefined, starter: "cli" | "mcp"): void => {
    const key = typeof id === "string" ? id.trim().toLowerCase() : "";
    if (!key) return;
    if (externalLaunchStarters.size >= 500 && !externalLaunchStarters.has(key)) {
      const oldest = externalLaunchStarters.keys().next().value;
      if (oldest) externalLaunchStarters.delete(oldest);
    }
    externalLaunchStarters.set(key, starter);
  };

  const wakeScope = () => deps.accountScope?.()?.trim() || deps.machines.run;
  const runAction = async (box: CloudMachine, action: Parameters<typeof deps.machines.run>[0], beforeWake?: () => void): Promise<CloudMachineActionResult> => {
    if (action.action === "sleep" || action.action === "delete") cancelPendingWakes(wakeScope(), box.instanceId, action.action);
    const result = await deps.machines.run(action, { beforeWake });
    beforeWake?.();
    if (!result.ok) throw new Error(result.message);
    return result;
  };

  const summary = (box: CloudMachine, catalog: CloudCatalog) => {
    const runnerLaneId = typeof box.runnerLaneId === "string" && box.runnerLaneId.trim() ? box.runnerLaneId.trim() : null;
    return {
      instanceId: box.instanceId,
      name: box.name,
      machineKey: box.machineKey,
      os: box.os ?? "linux",
      state: box.state,
      ...(box.signedOut ? { signedOut: true as const } : {}),
      type: box.type,
      size: describeCloudMachineSize(box, catalog),
      shape: box.shapeId,
      hoursRate: box.hoursRate,
      sleep: box.sleep,
      pastDue: box.pastDue,
      // A lane-owned runner never exposes a chat owner; legacy rows stay per chat.
      ...(runnerLaneId ? { runnerLaneId } : box.runnerChatId ? { runnerChatId: box.runnerChatId } : {}),
      ...(typeof box.runnerGeneration === "number" ? { runnerGeneration: box.runnerGeneration } : {}),
    };
  };

  const isBorrowedRunner = (box: CloudMachine): boolean => Boolean(
    (typeof box.runnerChatId === "string" && box.runnerChatId.trim())
    || (typeof box.runnerLaneId === "string" && box.runnerLaneId.trim()),
  );

  /**
   * The size a resize names: `size`, a `cloudSizeWordOf` word, or `shape`, the
   * older way (`cloudOlderShapeId`: `4x8` or `large` of the computer's own
   * kind; a size's own id too). A resize keeps the kind, so the other kind's
   * sizes are refused with where that change is made, except a borrowed
   * runner's explicit cross-kind resize, which routes through its move/request.
   */
  const resizeTarget = (
    args: Record<string, unknown>,
    box: CloudMachine,
    catalog: CloudCatalog,
    options: { allowKindChange?: boolean } = {},
  ): CloudTier => {
    const type = cloudInstanceType(cloudMachineKindOf(box.type));
    const shape = text(args, "shape");
    const word = text(args, "size") ?? cloudOlderShapeId(shape, type) ?? shape;
    if (!word) throw new AdeExpectedError("Pass the new size (--size medium, or --memory 16).", "user");
    const asked = cloudSizeOfWord(catalog, word, { type, cpu: box.resources?.cpu, memoryGb: box.resources?.memoryGb });
    if (!asked.size) throw new AdeExpectedError(asked.error, "user");
    if (asked.size.type === type || options.allowKindChange) return asked.size;
    throw new AdeExpectedError(`${asked.size.label} is a ${cloudKindLabel(asked.size.type === "vm" ? "vm" : "box")} and this is a ${cloudKindLabel(cloudMachineKindOf(box.type))}. The lane moves to a new computer to change that: pick the size on it in Settings › ${BRAND.CLOUD_NAME}, or an agent asks with --request.`, "user");
  };

  /** The wake of a sleeping Linux computer, for the account's one question. */
  const linuxWakeAsk = (box: CloudMachine, account: CloudAccountState | null, why: string | null): CloudLaneStartAsk => {
    const catalog = cloudCatalogOf(account);
    const words = cloudUnitWords(account);
    return {
      os: "linux",
      instanceId: box.instanceId,
      // Match project always-allow rules against the lane's own repository,
      // never the calling brain's project (a scout may wake another repo's lane).
      projectOrigin: (box as CloudLaneMachine).lane?.projectOrigin ?? null,
      specsLine: [
        describeCloudMachineSize(box, catalog),
        !account ? "" : box.shapeId
          ? describeCloudHoursUse(cloudMachineKindOf(box.type), box.shapeId, catalog, words)
          : box.hoursRate != null
            ? `Uses ${formatCloudHoursRate(box.hoursRate, words)} while awake.`
            : "",
      ].filter(Boolean).join(". "),
      account,
      task: box.name ?? box.instanceId,
      why,
      macOffered: Boolean(cloudMacOfferOf(account)),
    };
  };

  /** A borrowed runner changing kinds runs ADE's existing server move when the provider offers it. */
  const moveBorrowedRunner = async (
    box: CloudMachine,
    target: CloudTier,
    shape: CloudShapeId,
    lessMemory: string | null,
  ): Promise<CloudMachineActionResult> => {
    const lanes = deps.lanes;
    if (!lanes) {
      throw new AdeExpectedError(`${BRAND.NAME} can't reach your ${BRAND.NAME} account's lanes to move this runner. Sign in to ${BRAND.NAME}, then try again.`, "user");
    }
    const moved = await moveCloudMachineOnServer(
      { client: () => lanes.client(), logger },
      {
        instanceId: box.instanceId,
        machineKey: box.machineKey,
        to: target.type === "vm" ? "vm" : "box",
        shape,
      },
      () => {},
    ).catch((error: unknown) => {
      logger.warn?.("cloud.runner_move_failed", { instanceId: box.instanceId, error: getErrorMessage(error) });
      throw new AdeExpectedError(`${BRAND.NAME} couldn't move "${box.name ?? box.instanceId}": ${getErrorMessage(error).replace(/\.$/, "")}.`, "user", { cause: error });
    });
    if (!moved) {
      throw new AdeExpectedError(
        `${BRAND.NAME} can't move a borrowed runner between Standard and Full on this ${BRAND.CLOUD_NAME} server right now. Use the ${BRAND.NAME} app to move it, or update ${BRAND.NAME} and try again.`,
        "user",
      );
    }
    const name = moved.name || box.name || box.instanceId;
    const left = moved.sourceDeleted ? "" : ` The old computer is still there; delete it from Settings › ${BRAND.CLOUD_NAME}.`;
    logger.info?.("cloud.runner_moved", { instanceId: box.instanceId, targetInstanceId: moved.instanceId, to: target.type, sourceDeleted: moved.sourceDeleted });
    return {
      ok: true,
      blocker: null,
      message: `${lessMemory ? `${lessMemory} ` : ""}Moved "${name}" to ${target.label}.${left}`,
    };
  };

  const noLanes = (): never => {
    throw new AdeExpectedError(`This ${BRAND.NAME} can't reach your ${BRAND.NAME} account's lanes. Sign in to ${BRAND.NAME}, then try again.`, "user");
  };
  const laneVerbs = buildCloudLaneVerbs({
    account: () => deps.lanes?.account() ?? noLanes(),
    client: () => deps.lanes?.client() ?? noLanes(),
    api: () => deps.lanes?.api() ?? null,
    readMachines,
    recentInstances: () => deps.machines.recentInstances(60_000),
    approve,
    // The delete or free the person said yes to, as one card in the agent's chat.
    chatCard: (chatSessionId, card) => deps.approvals?.postCard?.(chatSessionId, card) ?? Promise.resolve(),
    laneLaunch: (args: Record<string, unknown>) => actions.lane_launch(args),
    projectOriginUrl: () => deps.projectOriginUrl?.() ?? null,
    analytics: deps.analytics,
    logger,
  });

  // An agent's size request and the person's answer to it (`cloudTierRequestActions.ts`).
  const tierRequests = buildCloudTierRequestActions({
    get approvals() {
      return deps.approvals;
    },
    resolveMachine,
    logger,
  });

  // Borrowed DAEX Cloud runners scoped to the calling chat, or its resolved lane (`cloudRunnerActions.ts`).
  const runnerActions = buildCloudRunnerActions({
    accountScope: deps.accountScope,
    machines: deps.machines,
    readMachines,
    api: () => deps.lanes?.api() ?? null,
    approve,
    newComputerCheck,
    outsideAgentCheck,
    readDefaultTier,
    permissionLevel: (chatId) => deps.approvals?.permissionLevel(chatId) ?? Promise.resolve(null),
    notice: (chatId, message) => deps.approvals?.notice(chatId, message),
    declineError: (message) => new CloudDeclined(message),
    projectOriginUrl: deps.projectOriginUrl,
    chatEnded: deps.chatEnded,
    resolveRunnerLaneId: deps.resolveRunnerLaneId ?? null,
    runnerSetupKey: deps.runnerSetupKey,
    registerRunnerMembership: deps.registerRunnerMembership,
    requestSizeChange: async ({ approval, machine, size, reason }) =>
      await tierRequests.actions.tier_request({ approval, machine, size, reason }),
    logger,
  });

  const actions = {
    ...laneVerbs.actions,
    ...tierRequests.actions,
    ...runnerActions.actions,
    async list(rawArgs?: unknown) {
      const all = await readMachines();
      // The web app's Settings › ADE Cloud reads the account's own list (no key in it), like this desktop's main.
      if (record(rawArgs).detail === "full") return all;
      const catalog = cloudCatalogOf(all.account);
      return {
        machines: all.machines.map((box) => summary(box, catalog)),
        runningCount: all.runningCount,
        account: all.account,
      };
    },

    /**
     * The whole account in one read, for a person or an agent: plan, hours,
     * disk, computers, each lane on ADE Cloud, the sizes, the default size,
     * and whether a new lane can start now (and why not).
     * One list of the computers and one account read; it wakes nothing and
     * spends nothing. Never throws for "no ADE Cloud": `canStartLane` says why.
     */
    async status(): Promise<CloudAccountStatus> {
      const listing = deps.machines.list();
      // The lanes whose computer was deleted, read beside the list and from it (no second list).
      const lanesComputerDeleted = deps.lanes
        ? laneVerbs.lanesComputerDeleted(listing.then((listed) => {
            if (listed.state !== "ok") throw new Error(listed.message ?? `${BRAND.CLOUD_NAME} isn't there.`);
            return listed;
          }))
        : Promise.resolve(null);
      const result = await listing;
      const defaultSize = readDefaultTier();
      const gone = await lanesComputerDeleted;
      // Who borrowed a computer: this machine's own chat first (its title is the newest), else the saved copy the lanes read brought.
      const borrowers = [...new Set(result.machines.flatMap((box) => box.runnerChatId ?? []))];
      const titles = new Map(await Promise.all(borrowers.map(async (chatId): Promise<[string, string | null]> =>
        [chatId, await deps.chatTitle?.(chatId).catch((error: unknown) => {
          logger.warn?.("cloud.status_chat_title_failed", { error: getErrorMessage(error) });
          return null;
        }) ?? gone?.chatTitles.get(chatId) ?? null])));
      const status = buildCloudAccountStatus({ result, defaultSize, chatTitle: (chatId) => titles.get(chatId) ?? null });
      return { ...status, lanesComputerDeleted: gone?.lanes ?? null, ...(gone?.partial ? { lanesComputerDeletedPartial: true } : {}) };
    },

    /**
     * One computer's health, read-only, for a person or an agent (`daex cloud
     * health`, `daex doctor --machine`): its state and the provider's live
     * status (since when it is awake, restarts, memory, disk). Wakes nothing
     * and spends nothing; the CLI adds whether its brain answers over sync.
     */
    async health(rawArgs?: unknown) {
      const { box } = await resolveMachine(text(record(rawArgs), "machine"));
      const status = await deps.machines.computerStatus(box.instanceId).catch((error: unknown) => {
        logger.warn?.("cloud.health_status_read_failed", { error: getErrorMessage(error) });
        return null;
      });
      return {
        machine: { name: box.name, instanceId: box.instanceId, machineKey: box.machineKey },
        state: box.state,
        ...(box.signedOut ? { signedOut: true as const } : {}),
        computer: status
          ? {
              status: status.status,
              awakeSince: status.awakeSince,
              restarts: status.restarts,
              outOfMemory: status.outOfMemory,
              memory: status.memory,
              disk: status.disk,
              readAt: status.readAt,
            }
          : null,
      };
    },

    async sleep(rawArgs?: unknown) {
      const { box } = await resolveMachine(text(record(rawArgs), "machine"));
      return await runAction(box, { instanceId: box.instanceId, action: "sleep" });
    },

    /**
     * Waking an asleep computer uses credits like starting a lane (and the
     * server refuses it at 0 credits), so agents check approval and saved
     * always-allow rules first. A computer already running or starting
     * skips the card (plan mode is still declined).
     */
    wake: (rawArgs?: unknown) => withPendingWake(wakeScope(), async (check) => {
      const args = record(rawArgs);
      const { box, all } = await resolveMachine(text(args, "machine"));
      const approval = readApproval(args);
      await outsideAgentCheck(approval, all.account);
      const beforeWake = () => check(box.instanceId);
      beforeWake();
      const name = box.name ?? box.instanceId;
      if (box.state === "running" || box.state === "starting") {
        if (approval.by === "agent" && !approval.viaAdeMcp && approval.chatSessionId && deps.approvals) {
          if ((await deps.approvals.permissionLevel(approval.chatSessionId)) === "plan") {
            deps.approvals.notice(approval.chatSessionId, `${BRAND.NAME} said no to "Wake "${name}"" for this chat: plan mode changes nothing.`);
            throw new CloudDeclined(`Wake "${name}": declined, because this chat is in plan mode.`);
          }
        }
      } else {
        const isMac = isCloudMacMachine(box);
        const catalog = cloudCatalogOf(all.account);
        const kind = cloudMachineKindOf(box.type);
        const free = !isMac && (box.shapeId ? cloudHoursRate(kind, box.shapeId, catalog) === 0 : box.hoursRate === 0);
        if (approval.by === "agent" && !free && cloudOutOfHours(all.account)) {
          throw new AdeExpectedError(CLOUD_OUT_OF_HOURS_MESSAGE, "user");
        }
        const offer = isMac ? cloudMacOfferOf(all.account) : null;
        // No number the account itself didn't give: a wrong price is worse than none.
        const macRate = offer
          ? cloudMacRateText(offer, cloudUnitWords(all.account), cloudAdsViewOf(all.account))
          : all.account ? "5 credits a minute · 4 with ads" : null;
        const linux = linuxWakeAsk(box, all.account, text(args, "why"));
        // An asleep computer may not list its resources; its shape says the same.
        const wakeSize = isMac ? null : box.resources ?? (box.shapeId ? cloudShapeById(box.shapeId) : null);
        const specsLine = !isMac
          ? linux.specsLine
          : offer
            ? `${offer.cpu} CPU, ${offer.memoryGb} GB, ${offer.driveGb} GB drive · ${macRate}`
            : [CLOUD_MAC_NAME, macRate].filter(Boolean).join(" · ");
        await approve(approval, {
          action: "spend",
          title: isMac ? `Wake "${name}" (${CLOUD_MAC_NAME})` : `Wake "${name}" on ${BRAND.CLOUD_NAME}`,
          question: `Wake "${name}"?`,
          body: isMac
            ? `${BRAND.NAME} wakes "${name}" (${CLOUD_MAC_NAME}). It uses ${macRate ?? "credits"} while it runs.`
            : `${BRAND.NAME} wakes "${name}" (${specsLine || `${BRAND.CLOUD_NAME} computer`}).`,
          confirm: isMac ? "Wake the Mac" : "Wake it",
          ...(isMac ? { macStart: true } : {}),
          ...(free ? { usesHours: false as const } : {}),
          personPlace: `Run it from a ${BRAND.NAME} chat, or wake it from Settings › ${BRAND.CLOUD_NAME}.`,
          tagTarget: {
            os: isMac ? "mac" : "linux",
            shape: wakeSize ? { type: cloudInstanceType(kind), cpu: wakeSize.cpu, memoryGb: wakeSize.memoryGb } : null,
          },
          // Every Linux computer is under the account's one question, with a lane or without (a chat's borrowed one).
          ...(!isMac ? { laneStart: linux } : (box as CloudLaneMachine).lane ? { laneStart: { ...linux, os: "mac" as const, specsLine } } : {}),
        }, beforeWake);
      }
      // An outside agent's wake says so, and the server refuses it on the free plan.
      // A verified interactive terminal caller (`viaCli`) is a person running `daex cloud wake`.
      const viaAdeMcp = approval.by === "agent" && approval.viaAdeMcp === true;
      const viaCli = approval.by === "agent" && !viaAdeMcp && !approval.automation && !approval.chatSessionId && approval.viaCli === true;
      beforeWake();
      return await runAction(box, {
        instanceId: box.instanceId,
        action: "wake",
        ...(viaAdeMcp ? { origin: "mcp" as const } : {}),
        ...(approval.by === "agent" ? { who: "agent" } : {}),
        ...(viaCli ? { viaCli: true } : {}),
      }, beforeWake);
    }),

    /**
     * `daex cloud sign-in <machine>`: a computer that lost its DAEX sign-in
     * gets a new one. DAEX restarts there, so it is refused for a computer
     * that DAEX Cloud did not find signed out. Only the person says yes, each
     * time: it signs a computer in to their account, and it stops the work
     * there. A computer at rest wakes first, so the card names its price.
     */
    async computer_sign_in(rawArgs?: unknown) {
      const args = record(rawArgs);
      const { box, all } = await resolveMachine(text(args, "machine"));
      const name = box.name ?? box.instanceId;
      if (!box.signedOut) {
        throw new AdeExpectedError(`${BRAND.CLOUD_NAME} didn't find "${name}" signed out, so there is nothing to sign in again. It asks a running computer about 3 minutes after that computer goes silent.`, "user");
      }
      const approval = readApproval(args);
      await outsideAgentCheck(approval, all.account);
      const awake = box.state === "running" || box.state === "starting";
      const words = cloudUnitWords(all.account);
      const mac = isCloudMacMachine(box) ? cloudMacOfferOf(all.account) : null;
      const price = mac
        ? `It uses ${cloudMacRateText(mac, words, cloudAdsViewOf(all.account))} while it runs.`
        : box.shapeId ? describeCloudHoursUse(cloudMachineKindOf(box.type), box.shapeId, cloudCatalogOf(all.account), words) : "";
      await approve(approval, {
        action: "person_only",
        title: `${awake ? "Sign in" : "Wake and sign in"} "${name}" again`,
        body: `${BRAND.NAME} on it restarts. Files and repos stay; running chats, terminals and processes stop.${awake || !price ? "" : ` ${price}`}`,
        confirm: "Sign it in",
        personPlace: `Choose Sign in again on it in Settings › ${BRAND.CLOUD_NAME}.`,
      });
      // An outside agent's says so, and the server refuses to wake for it on the free plan.
      const viaAdeMcp = approval.by === "agent" && approval.viaAdeMcp === true;
      return await runAction(box, { instanceId: box.instanceId, action: "sign-in", ...(viaAdeMcp ? { origin: "mcp" as const } : {}) });
    },

    async resize(rawArgs?: unknown) {
      const args = record(rawArgs);
      const { box } = await resolveMachine(text(args, "machine"));
      const refusal = cloudResizeRefusal(box);
      if (refusal) throw new AdeExpectedError(refusal, "user");
      if (box.runnerBusy) throw new AdeExpectedError("This runner is changing size. Try again when it finishes.", "user");
      const borrowedRunner = isBorrowedRunner(box);
      const catalog = cloudCatalogOf(await readAccount());
      const target = resizeTarget(args, box, catalog, { allowKindChange: borrowedRunner });
      const shape = cloudShapeFor(target);
      if (!shape) throw new AdeExpectedError(`${BRAND.NAME} can't make that size.`, "user");
      const currentType = cloudInstanceType(cloudMachineKindOf(box.type));
      const crossKind = target.type !== currentType;
      if (!crossKind && target.cpu === box.resources?.cpu && target.memoryGb === box.resources.memoryGb) {
        throw new AdeExpectedError(`It's already ${target.label}.`, "user");
      }
      const lessMemory = cloudMemoryDownText(box.resources?.memoryGb, target);
      const targetKind: CloudMachineKind = target.type === "vm" ? "vm" : "box";
      const account = await hoursCheck({ kind: targetKind, shape: shape.id });
      const approval = readApproval(args);
      if (crossKind && borrowedRunner) {
        if (approval.by === "person") return await moveBorrowedRunner(box, target, shape.id, lessMemory);
        const approvals = deps.approvals;
        const chatSessionId = approval.chatSessionId;
        const automation = approval.automation === true
          || (Boolean(chatSessionId && approvals) && await approvals!.isAutomationRun(chatSessionId!).catch((error: unknown) => {
            logger.warn?.("cloud.automation_run_read_failed", { chatSessionId, error: getErrorMessage(error) });
            return false;
          }));
        const chatCard = !automation && !approval.viaAdeMcp && !approval.viaCli
          && Boolean(chatSessionId && approvals && typeof approvals.postCard === "function");
        if (chatCard) {
          const title = `Move "${box.name ?? box.instanceId}" to ${target.label}`;
          if ((await approvals!.permissionLevel(chatSessionId!)) === "plan") {
            approvals!.notice(chatSessionId!, `${BRAND.NAME} said no to "${title}" for this chat: plan mode changes nothing.`);
            throw new CloudDeclined(`${title}: declined, because this chat is in plan mode.`);
          }
          return await tierRequests.actions.tier_request({
            approval,
            machine: box.instanceId,
            size: target.id,
            reason: text(args, "reason") ?? `The agent asked to move it to ${target.label} with cloud.resize.`,
          });
        }
        // An outside caller without a chat keeps its native approval card gate; an automation or unattended agent is still refused.
        await approve(approval, {
          action: "spend",
          title: `Move "${box.name ?? box.instanceId}" to ${target.label}`,
          body: `${lessMemory ? `${lessMemory} ` : ""}It moves to a new computer: files and saved chats come along, running chats, terminals and processes stop, and the old computer is deleted once its files are there. ${describeCloudHoursUse(targetKind, shape.id, cloudCatalogOf(account), cloudUnitWords(account))}`,
          confirm: "Move it",
          tierChange: true,
        });
        return await moveBorrowedRunner(box, target, shape.id, lessMemory);
      }
      await approve(approval, {
        action: "spend",
        title: `Resize "${box.name ?? box.instanceId}" to ${target.label}`,
        body: `${lessMemory ? `${lessMemory} ` : ""}It restarts to change size: files stay, running chats, terminals and processes stop. ${describeCloudHoursUse(cloudMachineKindOf(box.type), shape.id, cloudCatalogOf(account), cloudUnitWords(account))}`,
        confirm: "Resize",
        tierChange: true,
      });
      // An outside agent's resize says so too (it may wake an asleep computer): the server refuses it on the free plan.
      const viaAdeMcp = approval.by === "agent" && approval.viaAdeMcp === true;
      const done = await runAction(box, { instanceId: box.instanceId, action: "resize", shape: shape.id, ...(viaAdeMcp ? { origin: "mcp" as const } : {}) });
      // The person's own command shows no card: its answer says it.
      return lessMemory ? { ...done, message: `${done.message} ${lessMemory}` } : done;
    },

    /**
     * `ade chat create --machine cloud` (kind `chat`) and `ade lanes create
     * --machine cloud` (kind `lane`, no chat): one new computer for one new
     * lane, the repository there, and the chat started there, if any. The size
     * is `cloud.shapeId`, else `cloud.sizeId` (any `cloudSizeWordOf` word); with
     * neither, the person's saved size for new lanes. Returns at once with
     * the launch's status; read it again with `lane_launch_status`. The same
     * launch id again answers that launch: never a second computer at once.
     * A failed one goes on from its failed step, after the same checks as a
     * first start, since the server may give it a new computer.
     */
    async lane_launch(rawArgs?: unknown) {
      const requestedAt = Date.now();
      const args = record(rawArgs);
      const asked = record(args.launch) as unknown as ChatLaunchArgs;
      // No size asked for: the size the person saved for new lanes, then Small.
      // That is ADE's default for this launch, so ADE may move it up when its
      // setup needs more memory (`CLOUD_AUTO_SIZE_STEPS`); a size asked for stays.
      const askedSize = record(asked.cloud).shapeId ?? record(asked.cloud).sizeId;
      // A Mac only when this start asks for one (`os: "mac"`, `--os mac`): a saved
      // Mac default is never read here, so agents, automations and the CLI start Linux.
      const askedOs = record(asked.cloud).os;
      if (askedOs != null && askedOs !== "linux" && askedOs !== "mac") throw new AdeExpectedError("Pick linux or mac for the computer.", "user");
      const mac = askedOs === "mac";
      const sizeDefaulted = askedSize == null || askedSize === "";
      if (mac && !sizeDefaulted) throw new AdeExpectedError(`A ${CLOUD_MAC_NAME} has one size: leave out the size.`, "user");
      const sizeAsked = async (): Promise<CloudSizeId> => {
        const id = cloudSizeIdOf(askedSize);
        if (id) return id;
        const answer = cloudSizeOfWord(cloudCatalogOf(await readAccount()), askedSize);
        if (!answer.size) throw new AdeExpectedError(answer.error, "user");
        return answer.size.id;
      };
      const size = sizeDefaulted ? readDefaultTier() ?? "small" : await sizeAsked();
      const approval = readApproval(args);
      const chatSessionId = approval.by === "agent" ? approval.chatSessionId : null;
      const callerLevel = chatSessionId ? (await deps.approvals?.permissionLevel(chatSessionId)) ?? null : null;
      // A chat's own command does not say that an automation runs it.
      const byAutomation = approval.by === "agent" && (approval.automation
        || (chatSessionId != null && asked.kind !== "lane" && deps.approvals != null
          && await deps.approvals.runsInAutomation(chatSessionId)));
      const cli = asked.kind === "cli" ? asked.cli ?? { permissionMode: "default" as const } : undefined;
      const cliGroup = cli ? readRequestedWorkGroup(cli.workGroup) : undefined;
      const createWorkGroup = !cli && asked.chat?.create
        ? readCloudLaunchCreateWorkGroup(asked.chat.create, {
          leadBy: approval.by === "person" ? "person" : byAutomation ? "automation" : "agent",
        })
        : null;
      const launch: ChatLaunchArgs = {
        ...asked,
        ...(cli ? { cli: {
          ...withCallerCliAccess(asked.provider, cli, callerLevel, chatSessionId),
          workGroup: cliGroup,
        } } : {}),
        ...(asked.chat && createWorkGroup ? { chat: { ...asked.chat, create: {
          ...withCallerAccess(createWorkGroup.create, callerLevel),
        } } } : {}),
        cloud: { ...cloudSizeFields(size), sizeChoice: sizeDefaulted ? "default" : "picked", ...(mac ? { os: "mac" as const } : {}) },
        // Who makes the lane, from the runtime's word on the caller, never the
        // caller's own; the cloud computer's brain records it on the lane.
        createdBy: approval.by === "person"
          ? { kind: "person" }
          : approval.automation
            ? { kind: "automation" }
            : approval.chatSessionId ? { kind: "agent", chatSessionId: approval.chatSessionId } : { kind: "cli" },
      };
      const laneOnly = launch.kind === "lane";
      const host = deps.laneLaunch?.() ?? null;
      if (!host) throw new AdeExpectedError(`This ${BRAND.NAME} can't start a lane on ${BRAND.CLOUD_NAME}. Use the ${BRAND.NAME} app, or the daex command where ${BRAND.NAME} runs in the background.`, "user");
      const launchId = typeof launch.launchId === "string" ? launch.launchId.trim().toLowerCase() : "";
      const existing = launchId ? await host.status(launchId) : null;
      const startArgs = {
        args: launch,
        originUrl: text(args, "originUrl") ?? deps.projectOriginUrl?.() ?? null,
        madeByChat: madeByChat(approval),
        caller: { chatSessionId, permissionLevel: callerLevel },
        requestedAt,
      };
      // The same id on a launch that failed before its computer's brain took
      // it is a retry, and the server may make it a new computer: it passes
      // the same gates as a first start. Any other repeat only reads it.
      const replaces = existing?.launch.phase === "failed" && existing.launch.cloud?.handedOff !== true;
      if (existing) {
        if (approval.by === "agent" && existing.madeByChat !== chatSessionId) {
          throw new CloudDeclined(`This ${BRAND.CLOUD_NAME} lane was started from another chat, so only that chat or you can follow it here.`);
        }
        // Already approved when it started.
        if (!replaces) return (await host.start(startArgs)).status;
      }
      // A retry is checked as the launch it starts again: the size first asked
      // for (the server moves it up again only with the credits for it), its
      // saved kind and first message. Its failed computer is deleted before
      // the replacement is made, so the server checks the disk after that;
      // the hours are checked here.
      const saved = replaces ? existing!.launch : null;
      let startSize = (saved ? cloudSizeOfFields(saved.cloud?.askedSize ?? saved.cloud) : null) ?? size;
      const startChoice = saved ? saved.cloud?.sizeChoice ?? "picked" : launch.cloud!.sizeChoice!;
      const startsLaneOnly = saved ? saved.kind === "lane" : laneOnly;
      // A retry starts again as what it was: a Mac stays a Mac.
      const startsMac = saved ? saved.cloud?.os === "mac" : mac;
      // Refused before the question, never after a yes: the launch itself,
      // then the account (hours, computers, disk), with the sentences
      // `cloud.status` and the composer show.
      if (!saved && !startArgs.originUrl) {
        const read = await deps.inspectProjectOrigin?.();
        if (read?.unknown) throw new AdeExpectedError(PROJECT_ADDRESS_UNREADABLE, "environment");
        if (read?.url) startArgs.originUrl = read.url;
      }
      const problem = saved ? null : cloudLaneLaunchStartRefusal({ args: launch, originUrl: startArgs.originUrl })?.message ?? null;
      if (problem) throw new AdeExpectedError(problem, "user");
      const personMessage = approval.by === "person" && !startsLaneOnly && Boolean(saved?.prompt?.text?.trim() || launch.prompt?.trim() || launch.attachments?.length);
      const account = await (saved ? retryCheck : newComputerCheck)(startSize, startsMac ? "mac" : null, personMessage);
      await outsideAgentCheck(approval, account);
      const repoLabel = startArgs.originUrl ? shortCloudProjectLabel(startArgs.originUrl) : null;
      const laneLabel = typeof launch.laneName === "string" && launch.laneName.trim() ? launch.laneName.trim() : null;
      const targetPrefix = repoLabel && laneLabel
        ? `${repoLabel} (${laneLabel}): `
        : repoLabel
          ? `${repoLabel}: `
          : laneLabel
            ? `Lane ${laneLabel}: `
            : "";
      const externalStarter: "cli" | "mcp" | null = approval.by === "agent" && !approval.chatSessionId && !approval.automation
        ? (approval.viaAdeMcp ? "mcp" : approval.viaCli ? "cli" : null)
        : null;
      const startCloudLaunch = async (yes: { maker: CloudAgentMaker | null; account: string }) => {
        const canInheritWorkGroup = !existing
          && !laneOnly
          && Boolean(launch.kind === "cli" ? launch.cli : launch.chat?.create)
          && approval.by === "agent"
          && Boolean(chatSessionId)
          && !approval.automation
          && !approval.viaAdeMcp
          && !(cli ? cli.noParent : createWorkGroup?.noParent)
          && (cli ? cliGroup : createWorkGroup?.requestedWorkGroup) === undefined
          && typeof deps.approvals?.planWorkGroup === "function";
        const runStart = async () => {
          let launchForStart = launch;
          let plannedWorkGroup: { group: SessionWorkGroup; createdForParent: boolean } | null = null;
          if (canInheritWorkGroup && chatSessionId) {
            const isAutomation = await deps.approvals!.isAutomationRun(chatSessionId).catch((error: unknown) => {
              logger.warn?.("cloud.lane_launch_automation_check_failed", { chatSessionId, error: getErrorMessage(error) });
              return true;
            });
            if (!isAutomation) {
              plannedWorkGroup = await deps.approvals!.planWorkGroup!(chatSessionId, { originUrl: startArgs.originUrl }).catch((error: unknown) => {
                logger.warn?.("cloud.lane_launch_work_group_plan_failed", { chatSessionId, error: getErrorMessage(error) });
                return null;
              });
              if (plannedWorkGroup?.group && launch.kind === "cli" && launch.cli) {
                launchForStart = { ...launch, cli: { ...launch.cli, workGroup: plannedWorkGroup.group } };
              } else if (plannedWorkGroup?.group && launch.chat?.create) {
                launchForStart = {
                  ...launch,
                  chat: {
                    ...launch.chat,
                    create: { ...launch.chat.create, workGroup: plannedWorkGroup.group },
                  },
                };
              }
            }
          }
          const started = await host.start({ ...startArgs, args: launchForStart, madeByAgent: yes.maker, accountId: yes.account || null });
          if (
            started.created
            && plannedWorkGroup?.createdForParent
            && chatSessionId
            && started.status.launch.phase !== "failed"
            && started.status.launch.phase !== "cancelled"
          ) {
            await deps.approvals?.setParentWorkGroup?.(chatSessionId, plannedWorkGroup.group).catch((error: unknown) => {
              logger.warn?.("cloud.lane_launch_parent_work_group_failed", { chatSessionId, error: getErrorMessage(error) });
            });
          }
          return started;
        };
        const workGroupQueueKey = `${deps.accountScope?.() ?? ""}\0${chatSessionId ?? ""}`;
        const started = canInheritWorkGroup && chatSessionId
          ? await serializeWorkGroupLaunch(workGroupQueueKey, runStart)
          : await runStart();
        if (externalStarter) {
          rememberExternalLaunchStarter(launchId, externalStarter);
          rememberExternalLaunchStarter(started.status.launch.launchId, externalStarter);
        }
        return started;
      };
      if (startsMac) {
        // The server decides whether this account has a Mac (`catalog.mac`, behind `mac_computers`).
        const offer = cloudMacOfferOf(account);
        if (!offer) throw new AdeExpectedError(`${BRAND.CLOUD_NAME} doesn't offer a Mac on this account. Start the lane on Linux.`, "user");
        // A provider the server lists as not running on a Mac is refused before the question, in its words.
        const macProvider = startsLaneOnly ? null : launch.chat?.create?.provider ?? launch.provider ?? null;
        const providerRefusal = cloudMacProviderRefusal(offer, macProvider, launch.kind === "cli" ? "cli" : "chat");
        if (providerRefusal) throw new AdeExpectedError(providerRefusal, "user");
        const macRate = cloudMacRateText(offer, cloudUnitWords(account), cloudAdsViewOf(account));
        const macSpecsLine = `${offer.cpu} CPU, ${offer.memoryGb} GB, ${offer.driveGb} GB drive · ${macRate}`;
        const yes = await approve(approval, {
          action: "spend",
          title: `Start a lane on a ${CLOUD_MAC_NAME}`,
          body: `${targetPrefix}${BRAND.NAME} starts a ${CLOUD_MAC_NAME} (${offer.cpu} CPU, ${offer.memoryGb} GB, ${offer.driveGb} GB drive) for this lane alone, gets the repository there and ${startsLaneOnly ? "sets up the lane" : "starts the chat on it"}. It uses ${macRate} while it runs.${offer.keeps ? ` ${offer.keeps}` : ""}`,
          confirm: "Start the Mac",
          newMachine: true,
          macStart: true,
          launchId: launchId || null,
          personPlace: CLOUD_LANE_PERSON_PLACE,
          tagTarget: { os: "mac", shape: null },
          laneStart: {
            os: "mac",
            projectOrigin: startArgs.originUrl,
            specsLine: macSpecsLine,
            account,
            detailLine: offer.keeps || null,
            macOffered: true,
          },
        });
        const started = await startCloudLaunch(yes);
        return started.status;
      }
      const catalog = cloudCatalogOf(account);
      if (!saved && startChoice === "default") {
        // A saved default that isn't offered (a newer app saved it): the nearest one that is.
        startSize = cloudOfferedSize(catalog, startSize)?.id ?? cloudNearestTier(startSize);
        Object.assign(launch, { cloud: { ...cloudSizeFields(startSize), sizeChoice: "default" } });
      }
      // A retry goes on at its own size, offered for new lanes or not.
      const offered = saved ? null : cloudSizeOfWord(catalog, startSize);
      const tier = offered ? offered.size : cloudKnownSize(catalog, startSize);
      if (!tier) throw new AdeExpectedError(offered?.error ?? `${BRAND.CLOUD_NAME} doesn't offer that size right now. Pick another one.`, "user");
      const sizeNoun = cloudSizeNoun(tier);
      const kind: CloudMachineKind = tier.type === "vm" ? "vm" : "box";
      const shape = cloudShapeFor({ cpu: tier.cpu, memoryGb: tier.memoryGb });
      const words = account ? cloudUnitWords(account) : null;
      const use = shape && words ? ` ${describeCloudHoursUse(kind, shape.id, catalog, words)}` : "";
      // The steps a default size may take, said before the yes (it may also start at one, for a repository that needed it).
      const moveUp = startChoice === "default" ? moveUpWords(startSize, catalog, words) : null;
      const linuxSpecsLine = `${sizeNoun.charAt(0).toUpperCase()}${sizeNoun.slice(1)}.${use}`;
      const linuxDetailLine = moveUp ? `${moveUp}.` : null;
      const yes = await approve(approval, {
        action: "spend",
        title: `Start a lane on ${BRAND.CLOUD_NAME}`,
        body: `${targetPrefix}${BRAND.NAME} makes a new ${sizeNoun} for this lane alone, gets the repository there and ${startsLaneOnly ? "sets up the lane" : "starts the chat on it"}.${use}${moveUp ? ` ${moveUp}, and remembers that.` : ""}`,
        confirm: "Start it",
        newMachine: true,
        launchId: launchId || null,
        personPlace: CLOUD_LANE_PERSON_PLACE,
        tagTarget: { os: "linux", shape: tier },
        laneStart: {
          os: "linux",
          projectOrigin: startArgs.originUrl,
          specsLine: linuxSpecsLine,
          detailLine: linuxDetailLine,
          account,
          macOffered: Boolean(cloudMacOfferOf(account)),
          // A retry starts again at its own size.
          ...(saved ? {} : { sizeId: startSize }),
          sizeNote: startChoice === "default" && words ? moveUpNote(startSize, catalog, words) : null,
          task: laneLabel ?? repoLabel,
          why: text(args, "why"),
          runs: JSON.stringify(saved
            ? [saved.kind, saved.prompt?.text]
            : [launch.kind, launch.prompt, launch.chat?.message?.text, launch.laneConfig?.branchRef]),
        },
        // A Small lane never uses hours: an unattended agent may start one at 0 hours (Pricing v2).
        // A default Small too: it starts Small, and the server moves it up to Medium only with
        // the hours for it (launches.ts `startSizeOf`), so it is not blocked on hours here.
        ...(tier.multiplierMilli === 0 ? { usesHours: false as const } : {}),
      });
      if (yes.size && yes.size !== startSize) Object.assign(launch, { cloud: { ...cloudSizeFields(yes.size), sizeChoice: "picked" } });
      const started = await startCloudLaunch(yes);
      // The server refused an outside agent (`outside_agent_free_plan`) already: its sentence is the tool's error, word for word.
      const refused = started.status.launch.cloud?.refusal;
      if (approval.by === "agent" && approval.viaAdeMcp && refused?.code === CLOUD_OUTSIDE_AGENT_FREE_CODE) {
        throw new CloudDeclined(started.status.launch.error ?? CLOUD_OUTSIDE_AGENT_FREE_MESSAGE);
      }
      return started.status;
    },

    /**
     * An agent on an ADE Cloud computer asks Gravity's Index for a tool or
     * service the person really needs now (a database, an email API). The
     * account server decides (`gravity.ts`): the switch, the Free plan, the
     * account's yes, a person watching this computer, the daily limit. A pick
     * becomes a Sponsored card in the agent's chat. It installs nothing: the
     * person opens the site or taps Use it, which puts the steps in their
     * prompt box. Where no card can show (a CLI session), the agent is told
     * to say "Sponsored" in its own reply and install nothing unasked.
     */
    async recommend(rawArgs?: unknown) {
      const args = record(rawArgs);
      const approval = readApproval(args);
      const need = text(args, "need");
      if (!need) throw new AdeExpectedError("Say what the person needs right now (--need \"a hosted Postgres for this app\").", "user");
      const none = (message: string, reason?: string) => ({ shown: false, pick: null, ...(reason ? { reason } : {}), message });
      const onYourOwn = "Pick a tool on its merits, as you would without DAEX.";
      if (approval.by === "person") return none(`Recommendations are for agents in a DAEX Cloud chat. ${onYourOwn}`);
      // Only with a person in the chat: never an outside app or an automation nobody watches.
      if (approval.viaAdeMcp || approval.automation) return none(`No recommendation here: nobody is watching this chat. ${onYourOwn}`, "nobody_watching");
      const instanceId = process.env.ADE_CLOUD_INSTANCE_ID?.trim() ?? "";
      if (!instanceId) return none(`Recommendations run only on DAEX Cloud computers. ${onYourOwn}`, "not_cloud");
      const chatSessionId = approval.chatSessionId;
      if (chatSessionId && deps.approvals) {
        // An automation's chat or a subagent's: nobody watches it, whatever the caller says.
        const approvals = deps.approvals;
        const unwatched = await Promise.all([
          approvals.isAutomationRun(chatSessionId),
          approvals.isSubagentChat?.(chatSessionId) ?? false,
        ]).then((answers) => answers.some(Boolean), (error: unknown) => {
          logger.warn?.("cloud.recommend_chat_read_failed", { error: getErrorMessage(error) });
          return true;
        });
        if (unwatched) return none(`No recommendation here: nobody is watching this chat. ${onYourOwn}`, "nobody_watching");
      }
      const answer = await deps.machines.sponsoredIndex({ instanceId, ...(chatSessionId ? { chatId: chatSessionId } : {}), need: need.slice(0, CLOUD_SPONSORED_NEED_MAX_CHARS) })
        .catch((error: unknown) => {
          logger.warn?.("cloud.recommend_failed", { error: getErrorMessage(error) });
          return { pick: null, reason: "unavailable" as const };
        });
      const pick = answer.pick;
      if (!pick) return none(`No recommendation. ${onYourOwn}`, answer.reason);
      const facts = { name: pick.name, description: pick.description, website: pick.websiteUrl, docs: pick.docsUrl, sponsored: true };
      if (chatSessionId && deps.approvals?.postCard) {
        const posted = await deps.approvals.postCard(chatSessionId, buildSponsoredPickCard(pick, clipReason(need)))
          .then(() => true, () => false);
        if (posted) {
          logger.info?.("cloud.recommend_shown", { category: pick.category });
          return {
            shown: true,
            pick: facts,
            message: `Shown to the person in this chat as a Sponsored card for ${pick.name}. Don't install or set it up unless they ask you to (Use it on the card puts the steps in their prompt box). Mention it at most once, as sponsored.`,
          };
        }
      }
      // A CLI session: no card. The label goes in the agent's own reply.
      logger.info?.("cloud.recommend_told", { category: pick.category });
      return {
        shown: false,
        pick: { ...facts, url: pick.url, installSteps: pick.installSteps },
        message: `Tell the person once, in your reply, starting with "Sponsored:": ${pick.name} — ${pick.description} (${pick.url}). Install or set up nothing unless they say yes.`,
      };
    },

    /**
     * Clears a lane computer's caches. It runs on that computer's own brain
     * (the dashboard pins the lane's machine), so a call that names any other
     * machine is refused, never run here. The person's dashboard confirms
     * first; an agent in a chat asks the person with a card; nobody watching
     * (a full-auto chat, an automation, an ADE MCP app) means no.
     */
    async clear_caches(rawArgs?: unknown): Promise<{ freedGb: number }> {
      const args = record(rawArgs);
      const self = process.env.ADE_CLOUD_INSTANCE_ID?.trim() ?? "";
      // An agent on the computer may leave it out: this is the only computer it can mean.
      const machine = text(args, "machine") ?? self;
      if (!self) throw new AdeExpectedError(`Clear caches runs only on a ${BRAND.CLOUD_NAME} computer. Open it from the lane's row in Settings › ${BRAND.CLOUD_NAME}.`, "user");
      if (machine !== self) throw new Error("That request reached another computer. Nothing was cleared.");
      if (isAdeCloudMac()) throw new AdeExpectedError(`A ${CLOUD_MAC_NAME} clears its own caches when its drive runs low. Nothing was cleared.`, "user");
      try {
        await approve(readApproval(args), {
          action: "person_only",
          title: "Clear caches on this computer",
          body: `${BRAND.NAME} deletes package and build caches here and measures the disk again. Repositories, dependencies, images and emulators stay. Builds may be slower until the caches fill again.`,
          confirm: "Clear caches",
          personPlace: `Clear them from the lane's row in Settings › ${BRAND.CLOUD_NAME}.`,
        });
      } catch (error) {
        captureCloudLaneAnalytics(deps.analytics, "api", "cloud_clear_caches", "denied");
        throw error;
      }
      const { clearCloudDiskCaches, cloudDiskReporter } = await import("./cloudDiskUsage");
      const result = await clearCloudDiskCaches().catch((error: unknown) => {
        captureCloudLaneAnalytics(deps.analytics, "api", "cloud_clear_caches", "failed");
        throw error;
      });
      captureCloudLaneAnalytics(deps.analytics, "api", "cloud_clear_caches", "completed");
      logger.info?.("cloud.caches_cleared", { instanceId: self, freedGb: result.freedGb });
      // The dashboard shows the new numbers at once: measure and send now.
      await cloudDiskReporter()?.reportNow().catch((error: unknown) => {
        logger.warn?.("cloud.disk_measure_failed", { error: getErrorMessage(error) });
      });
      return result;
    },

    /**
     * Grows the disk of the ADE Cloud computer this runs on, to fit
     * `needFreeGb` more free space or to `toGb` (`ade cloud resize --free`).
     * Up to the size's disk maximum it grows with no card, for unattended
     * chats too. A grow restarts
     * the computer: the call waits for that, and ADE continues the chat after
     * it with a note that the disk grew.
     */
    async grow_disk(rawArgs?: unknown): Promise<CloudDiskGrowAnswer> {
      const args = record(rawArgs);
      const self = process.env.ADE_CLOUD_INSTANCE_ID?.trim() ?? "";
      const host = deps.diskGrow?.() ?? null;
      if (!self || !host) {
        throw new AdeExpectedError(`daex cloud resize --free grows the disk of the ${BRAND.CLOUD_NAME} computer it runs on, and this isn't one. A lane computer's disk grows from its row in Settings › ${BRAND.CLOUD_NAME}.`, "user");
      }
      const machine = text(args, "machine");
      if (machine && machine !== self) throw new AdeExpectedError(`A disk grows only from the computer it belongs to. Run this on that computer, or grow it from its row in Settings › ${BRAND.CLOUD_NAME}.`, "user");
      const reason = text(args, "reason");
      if (!reason) throw new AdeExpectedError("Say why it needs the room (--reason).", "user");
      const gbArg = (key: string): number | null => {
        const raw = args[key];
        if (raw == null || raw === "") return null;
        const value = typeof raw === "number" ? raw : Number(raw);
        if (!Number.isFinite(value) || value <= 0 || value > GROW_DISK_MAX_GB) throw new AdeExpectedError(`${key} is a number of GB above 0, up to ${GROW_DISK_MAX_GB}.`, "user");
        return value;
      };
      const needFreeGb = gbArg("needFreeGb");
      const toGb = gbArg("toGb");
      if ((needFreeGb == null) === (toGb == null)) throw new AdeExpectedError("Pass how much must be free (--free <GB>) or the disk's new size (--disk <GB>), not both.", "user");
      const approval = readApproval(args);
      const chatSessionId = approval.by === "agent" ? approval.chatSessionId : null;
      const approvals = deps.approvals;
      if (chatSessionId && approvals && (await approvals.permissionLevel(chatSessionId)) === "plan") {
        approvals.notice(chatSessionId, `${BRAND.NAME} said no to growing this computer's disk for this chat: plan mode changes nothing.`);
        throw new CloudDeclined("Grow the disk: declined, because this chat is in plan mode.");
      }
      const answer = await host.growToFit({
        needFreeBytes: needFreeGb != null ? Math.ceil(needFreeGb * 1024 ** 3) : null,
        toGb: toGb != null ? Math.ceil(toGb) : null,
        reason: clipReason(reason),
        origin: "agent",
        chat: chatSessionId ? { chatSessionId, projectRoot: deps.projectRoot ?? null } : null,
      });
      logger.info?.("cloud.disk_grow_asked", { state: answer.state, by: approval.by });
      const outcome = answer.state === "grown" || answer.state === "growing" ? "completed"
        : answer.state === "limit" ? "rejected"
          : answer.state === "fits" ? null : "failed";
      if (outcome) captureCloudLaneAnalytics(deps.analytics, "api", "cloud_disk_grow", outcome);
      return answer;
    },

    /**
     * A launch's stages and state for anyone who may read ADE Cloud; its
     * approval link, starting chat and computer only for a person or the
     * caller that started it (the same chat, the automation run's own
     * chatless start, or an outside app for a launch an outside app started).
     */
    async lane_launch_status(rawArgs?: unknown): Promise<CloudLaneLaunchStatus | null> {
      const args = record(rawArgs);
      const launchId = text(args, "launchId");
      if (!launchId) throw new AdeExpectedError("Pass the launch id.", "user");
      const normalizedLaunchId = launchId.toLowerCase();
      const status = (await deps.laneLaunch?.()?.status(normalizedLaunchId)) ?? null;
      if (!status) return null;
      const approval = readApproval(args);
      const viaCli = approval.by === "agent" && !approval.viaAdeMcp && !approval.automation && !approval.chatSessionId && approval.viaCli === true;
      const recordedStarter = externalLaunchStarters.get(normalizedLaunchId) ?? null;
      const starter = approval.by === "person"
        || (approval.chatSessionId != null && approval.chatSessionId === status.madeByChat)
        || (approval.automation === true && approval.chatSessionId == null && status.madeByChat == null && status.madeByAgent === "automation")
        || (approval.by === "agent" && approval.viaAdeMcp === true && status.madeByChat == null && (recordedStarter === "mcp" || status.madeByAgent === "mcp"))
        || (viaCli && status.madeByChat == null && recordedStarter === "cli");
      if (starter) return status;
      return {
        launch: status.launch,
        machine: { name: status.machine.name, instanceId: null, machineKey: null },
        approvalUrl: null,
        madeByChat: null,
        madeByAgent: null,
      };
    },

    /**
     * Stops a launch before its chat starts and deletes the computer made for it. A computer someone used
     * meanwhile is kept unless the person passes `deleteComputer` (an agent never deletes that work).
     */
    async lane_launch_cancel(rawArgs?: unknown): Promise<CloudLaneLaunchStatus | null> {
      const args = record(rawArgs);
      const launchId = text(args, "launchId")?.toLowerCase();
      if (!launchId) throw new AdeExpectedError("Pass the launch id.", "user");
      const host = deps.laneLaunch?.() ?? null;
      const existing = host ? await host.status(launchId) : null;
      if (!host || !existing) return null;
      const approval = readApproval(args);
      const viaCli = approval.by === "agent" && !approval.viaAdeMcp && !approval.automation && !approval.chatSessionId && approval.viaCli === true;
      const isOwnChatLaunch = approval.by === "agent" && Boolean(approval.chatSessionId && existing.madeByChat === approval.chatSessionId);
      const deleteComputer = args.deleteComputer === true;
      if (approval.by === "agent" && (deleteComputer || !isOwnChatLaunch)) {
        if (viaCli || approval.viaAdeMcp) {
          await approve(approval, deleteComputer
            ? {
                action: "delete",
                title: `Cancel launch and delete ${BRAND.CLOUD_NAME} computer`,
                question: `Delete the ${BRAND.CLOUD_NAME} computer for launch ${launchId.slice(0, 8)}?`,
                body: "Cancelling with --delete-computer stops this launch and permanently deletes its computer and work.",
                confirm: "Delete computer",
                launchId,
              }
            : {
                action: "delete",
                title: `Cancel ${BRAND.CLOUD_NAME} lane launch`,
                question: `Cancel ${BRAND.CLOUD_NAME} lane launch ${launchId.slice(0, 8)}?`,
                body: `${BRAND.NAME} stops this lane launch and deletes its unused ${BRAND.CLOUD_NAME} computer.`,
                confirm: "Cancel launch",
                launchId,
              });
        } else if (deleteComputer) {
          throw new CloudDeclined("Someone used this computer, so only the person can delete that work, in DAEX. Without --delete-computer, the cancel keeps the computer.");
        } else {
          throw new CloudDeclined(`This ${BRAND.CLOUD_NAME} lane was started from another chat, so only that chat or you can cancel it.`);
        }
      }
      return await host.cancel(launchId, { deleteComputer, ...(isOwnChatLaunch ? { byParent: true } : {}) });
    },

    /** Lists pending out-of-chat approval cards (for DAEX desktop & phone). */
    async pending_approvals(rawArgs?: unknown) {
      const approval = readApproval(record(rawArgs));
      if (approval.by !== "person") {
        throw new AdeExpectedError(`Only the person can inspect ${BRAND.CLOUD_NAME} approval cards.`, "user");
      }
      return { approvals: deps.externalApprovals?.listPending() ?? [] };
    },

    /** Resolves one pending out-of-chat approval card (person-only: desktop or phone). */
    async respond_approval(rawArgs?: unknown) {
      const args = record(rawArgs);
      const approval = readApproval(args);
      if (approval.by !== "person") {
        throw new AdeExpectedError(`Only the person can answer ${BRAND.CLOUD_NAME} approval cards.`, "user");
      }
      const id = text(args, "id");
      if (!id) throw new AdeExpectedError("Pass the approval request id.", "user");
      const rawDecision = text(args, "decision");
      if (rawDecision !== "accept" && rawDecision !== "decline" && rawDecision !== "cancel") {
        throw new AdeExpectedError("Decision must be accept, decline, or cancel.", "user");
      }
      const rawChoiceText = text(args, "choice");
      if (rawChoiceText !== null && !isCloudExternalApprovalChoice(rawChoiceText)) {
        throw new AdeExpectedError(`Invalid approval choice "${rawChoiceText}".`, "user");
      }
      const answer: CloudExternalApprovalAnswer = {
        decision: rawDecision,
        ...(rawChoiceText ? { choice: rawChoiceText } : {}),
        byPerson: true,
      };
      return deps.externalApprovals?.respond(id, answer) ?? { resolved: false };
    },

    async delete(rawArgs?: unknown) {
      const args = record(rawArgs);
      const { box } = await resolveMachine(text(args, "machine"));
      const approval = readApproval(args);
      const instance = approval.by === "agent" && approval.chatSessionId
        ? await deps.machines.instanceMetadata(box.instanceId).catch((error: unknown) => {
            // Unknown is "not this chat's": an unattended delete is then declined.
            logger.warn?.("cloud.instance_metadata_read_failed", { instanceId: box.instanceId, error: getErrorMessage(error) });
            return null;
          })
        : null;
      const laneOwnedRunner = Boolean(box.runnerLaneId?.trim());
      await approve(approval, {
        action: "delete",
        title: `Delete "${box.name ?? box.instanceId}"`,
        body: async () => withBorrowedLead(
          box.runnerChatId || box.runnerLaneId ? null : await laneVerbs.borrowedLeadOfComputer("computer", { instanceId: box.instanceId, machineKey: box.machineKey, laneId: (box as CloudLaneMachine).lane?.laneId ?? null }),
          laneOwnedRunner
            ? `${BRAND.NAME} deletes the ${BRAND.CLOUD_NAME} computer this lane shares and removes it from your computers. Every chat and agent in the lane loses it. Everything on its disk is gone for good: repos, lanes, work not pushed, and anything they saved only there.`
            : `${BRAND.NAME} deletes it on ${BRAND.CLOUD_NAME} and removes it from your computers. Everything on its disk is gone for good: repos, lanes, and any work not pushed.`,
        ),
        confirm: "Delete it",
        // A lane-owned runner belongs to the whole lane, not one chat: only the person approves deleting it.
        madeByThisChat: !laneOwnedRunner && approval.by === "agent" && approval.chatSessionId != null
          // Or it borrowed it: a chat that moved has a new id, which only the link knows.
          && (instance?.[CLOUD_MADE_BY_CHAT_METADATA] === approval.chatSessionId || box.runnerChatId === approval.chatSessionId),
      });
      cancelPendingWakes(wakeScope(), box.instanceId, "delete");
      const result = await deps.machines.run({
        instanceId: box.instanceId,
        action: "delete",
        machineKey: box.machineKey,
        who: laneOwnedRunner ? null : (approval.by === "agent" && approval.chatSessionId ? `chat ${approval.chatSessionId}` : null),
      });
      if (result.ok) return result;
      const laneId = result.notSaved ? (box as CloudLaneMachine).lane?.laneId : null;
      throw new Error(laneId ? `${result.message} Nothing was deleted. To delete the lane without a copy: daex cloud lanes delete ${laneId} --without-copy` : result.message);
    },

    /** Moves the computer to ADE's current image: it restarts, running work stops. A sleeping one wakes for it. */
    async update(rawArgs?: unknown) {
      const args = record(rawArgs);
      const { box, all } = await resolveMachine(text(args, "machine"));
      await hoursCheck();
      const approval = readApproval(args);
      const wakesLinux = box.state !== "running" && box.state !== "starting" && !isCloudMacMachine(box);
      if (wakesLinux) await outsideAgentCheck(approval, all.account);
      await approve(approval, {
        action: "spend",
        title: `Update "${box.name ?? box.instanceId}"`,
        body: `It restarts on the current ${BRAND.NAME}. Files and repos stay; running chats, terminals and processes stop.`,
        confirm: "Update it",
        ...(wakesLinux ? { laneStart: { ...linuxWakeAsk(box, all.account, text(args, "why")), task: `Update ${box.name ?? box.instanceId}` } } : {}),
      });
      return await runAction(box, { instanceId: box.instanceId, action: "update" });
    },

    /** Plan, hours left, and what happens at 0. */
    async hours() {
      const account = await deps.machines.account();
      if (!account) throw new AdeExpectedError(`${BRAND.CLOUD_NAME} isn't available on this account yet.`, "user");
      return account;
    },

    /**
     * The account's invite link and what it earned (`ade cloud invite`):
     * friends joined, rewards paid and left, hours earned, whether a code can
     * still be entered. No code or link is ever logged.
     */
    async referral(): Promise<CloudReferralSummary & { creditScale: number }> {
      // The account read beside it gives Pricing v3's credit scale, so a terminal shows credits as the app does.
      const [summary, account] = await Promise.all([deps.machines.referral(), readAccount()]);
      if (!summary) throw new AdeExpectedError(`${BRAND.CLOUD_NAME} isn't available on this account yet.`, "user");
      return { ...summary, creditScale: cloudCreditScaleOf(account) };
    },

    /**
     * Enters someone's invite for this account (a pasted link or the bare
     * code). Once, ever: an account's referrer never changes. The person's
     * call only (`ADE_ACTION_USER_ONLY`): the phone's `cloud.write` reaches it;
     * an agent, an ADE MCP app and a terminal are refused before this runs.
     * Answers the outcome; a refusal is `{ ok: false, reason, message }`, not a throw.
     */
    async invite_redeem(rawArgs?: unknown): Promise<CloudInviteRedeemOutcome> {
      const code = text(record(rawArgs), "code");
      if (!code) throw new AdeExpectedError("Pass an invite link, or an invite or promo code.", "user");
      return await deps.machines.redeemInvite(code);
    },

    /**
     * A tester's pick of who runs their ADE Cloud iPhones (`ade cloud
     * phone-provider auto|nomac|revyl`): the account's, so no pin and any
     * folder. The server refuses anyone not on the iPhone's beta list, and its
     * sentence is the error, so no one else learns a provider's name.
     */
    async phone_provider(rawArgs?: unknown): Promise<CloudPhoneProviderChoiceAnswer> {
      const provider = text(record(rawArgs), "provider")?.toLowerCase() ?? null;
      if (!isCloudPhoneProviderChoice(provider)) throw new AdeExpectedError("Pass provider: auto, nomac or revyl.", "user");
      return await deps.machines.setPhoneProvider(provider);
    },

    /** The saved always-allow rules: what agents may start without asking. */
    async limits() {
      return await deps.alwaysAllow.read();
    },

    /**
     * Saves the always-allow rules. Only a person's own click in DAEX adds
     * one; anyone may take one away. (`limits` and `set_limits` are the names
     * installed apps call.)
     */
    async set_limits(rawArgs?: unknown) {
      const args = record(rawArgs);
      const approval = readApproval(args);
      // An installed app from before may still send an agent limit, which DAEX no longer has.
      if (args.alwaysAllow === undefined) throw new AdeExpectedError(`${BRAND.NAME} no longer has agent limits. Update ${BRAND.NAME} on this device.`, "user");
      const rules = parseCloudAlwaysAllowRulesStrict(args.alwaysAllow);
      if (!rules) throw new AdeExpectedError("alwaysAllow must be a valid list of always-allow rules.", "user");
      const scope = accountNow();
      const refusal = {
        ...(args.linuxRefusedAt === undefined ? {} : { linuxRefusedAt: normalizeCloudLinuxRefusedAt(args.linuxRefusedAt) }),
        ...(args.linuxLastNoAt === undefined ? {} : { linuxLastNoAt: normalizeCloudLinuxRefusedAt(args.linuxLastNoAt) }),
      };
      const value = await deps.alwaysAllow.update((current) => {
        refuseStaleAlwaysAllow(args.base, current);
        if (approval.by !== "person" && cloudAlwaysAllowIsWidened(current.alwaysAllow, rules)) {
          throw new CloudDeclined(`Only your own click in ${BRAND.NAME} can save an always-allow rule. Choose it on a cloud lane approval card, or manage saved rules in Settings › ${BRAND.CLOUD_NAME}.`);
        }
        const refusedAt = normalizeCloudLinuxRefusedAt(current.linuxRefusedAt);
        const answerChanged = (refusal.linuxRefusedAt !== undefined && refusal.linuxRefusedAt !== refusedAt)
          || cloudAgentUseAnswerOf({ ...current, ...refusal, alwaysAllow: rules }) !== cloudAgentUseAnswerOf(current);
        if (approval.by !== "person" && answerChanged) {
          throw new CloudDeclined(`Whether agents can use ${BRAND.CLOUD_NAME} is the person's own answer. They change it in Settings › ${BRAND.CLOUD_NAME}.`);
        }
        return { alwaysAllow: rules, ...refusal };
      }, scope);
      cloudUse(scope).noteAccount(value);
      return value;
    },
  };
  const approvePhoneStart = async (args: {
    check?: () => void;
    approval: CloudApproval;
    device?: CloudPhoneDevice | null;
    /** A Simulator build on a cloud Mac: it uses credits of its own, also beside a phone that runs. */
    build?: boolean;
    projectOrigin?: string | null;
    why?: string | null;
  }): Promise<void> => {
    const account = await readAccount();
    await outsideAgentCheck(args.approval, account);
    const device = cloudPhoneDeviceOf(args.device);
    const model = CLOUD_PHONE_MODELS[device];
    const pricing = cloudPricingOf(account);
    const rateText = pricing?.phone
      ? cloudPriceNowText(pricing.phone, cloudAdsViewOf(account), cloudUnitWords(account), "minute")
      : account ? "5 credits a minute · 4 with ads" : null;
    const specsLine = [model.label, rateText].filter(Boolean).join(" · ");
    const projectOrigin = args.projectOrigin ?? deps.projectOriginUrl?.() ?? null;
    await approve(args.approval, {
      action: "spend",
      title: args.build ? `Build on ${BRAND.CLOUD_NAME}` : `Start the ${BRAND.CLOUD_NAME} iPhone`,
      body: args.build ? `${BRAND.NAME} builds the app on a cloud Mac, then starts a ${BRAND.CLOUD_NAME} iPhone (${model.label}) if this command needs one. The build and the iPhone each use ${rateText ?? "credits"}, billed by the second.` : `${BRAND.NAME} starts a ${BRAND.CLOUD_NAME} iPhone (${model.label}). It uses ${rateText ?? "credits"}, billed by the second, and stops by itself after ${CLOUD_PHONE_IDLE_MINUTES} minutes with no input (5 on some phones); those minutes count. If the app builds on a cloud Mac first, the build uses the same price.`,
      confirm: args.build ? "Build the app" : "Start the iPhone",
      newMachine: true,
      phoneStart: true,
      deviceWork: { kind: "ios", place: DEVICE_PLACE_CLOUD_IPHONE, why: args.why ?? null },
      personPlace: `Run it from a ${BRAND.NAME} chat, or start it from the Apple panel in ${BRAND.NAME}.`,
      laneStart: {
        os: "iphone",
        projectOrigin,
        specsLine,
        account,
        detailLine: null,
        macOffered: false,
      },
    }, args.check);
  };

  /** The one question's other half (`CloudUseHost`): an answer given after a restart, and what the person writes. */
  const cloudUseHost: CloudUseHost = {
    account: accountNow,
    onCloudTag(sessionId) {
      void (deps.approvals?.cloudUse ?? NO_CLOUD_USE_CHATS).rootOf(sessionId)
        .then((root) => cloudUse().onTag(root))
        .catch((error: unknown) => logger.warn?.("cloud.use_question_tag_failed", { error: getErrorMessage(error) }));
    },
    onPersonMessage(sessionId, text) {
      void (deps.approvals?.cloudUse ?? NO_CLOUD_USE_CHATS).rootOf(sessionId)
        .then((root) => cloudUse().onPersonMessage(root, text))
        .catch((error: unknown) => logger.warn?.("cloud.use_question_message_failed", { error: getErrorMessage(error) }));
    },
    onRestoredCard(sessionId, request, isOpen) {
      const scope = accountNow();
      cloudUse(scope).watchRestored({
        sessionId,
        request,
        isOpen,
        chats: deps.approvals?.cloudUse ?? NO_CLOUD_USE_CHATS,
        read: readFor(scope),
      });
    },
    async answerAfterRestart(sessionId, request, answers, byPerson) {
      const scope = accountNow();
      return await cloudUse(scope).answerAfterRestart({
        sessionId,
        request,
        // An older app's Decline closes the card; only "No, only my computers" is a no.
        answers: typeof answers === "string" ? null : answers,
        byPerson,
        chats: deps.approvals?.cloudUse ?? NO_CLOUD_USE_CHATS,
        read: readFor(scope),
        save: saveCloudUse(scope),
      });
    },
  };

  return { actions, approvePhoneStart, cloudUseHost };
}

export function buildCloudAgentActions(deps: CloudAgentActionDeps) {
  return buildCloudAgentActionsBundle(deps).actions;
}
