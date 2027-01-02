/**
 * DAEX Scouts (`bot` in code): where a scout lives, and the brain's side of
 * every call to one.
 *
 * A scout's chat and memory live on its home only (CLAUDE.md, "Built for
 * remote machines"). This router answers three questions for the brain:
 *
 * - **resolve**: is the scout hosted on this machine (in its project's
 *   runtime, for a project's CTO with a checkout here, or in the bots scope),
 *   on another of the person's computers, or on its DAEX Cloud computer?
 * - **call** (`bots.call` on this brain): runs one `BotsCallMethod` on a
 *   scout hosted HERE, after the policy check (`botsCallRefusal`). It never
 *   forwards: a scout hosted elsewhere is a refusal with
 *   `code: "bot_not_hosted_here"`, and the caller routes by its
 *   `BotMachineTarget`.
 * - **port** (`BotHostPort`, handed to every chat service the brain makes):
 *   the scout tools' way out. In process when the home is here; over
 *   `machines.call` to a live computer of the person; through the account's
 *   queue (`origin: "bot"`) for a DAEX Cloud home at rest. An own computer
 *   that is off answers `home_offline`; a cloud home never does (a deleted
 *   cloud computer is launched again with `kind: "bot"`, and the ask waits
 *   for it on disk). `ask` records the waiting parent here first
 *   (`recordRemoteChild` under `botAskChildSessionId`), so the answer is
 *   accepted on this machine and nowhere else.
 *
 * It also keeps `bots.status.<id>`: the home brain writes it on change only,
 * at most once every 2 s per scout (a timer runs only while a newer status
 * waits for its slot), and tells subscribers (`bots.subscribeEvents`).
 * Nothing here polls.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { AdeRuntime, BufferedEvent } from "../../bootstrap";
import {
  parseCodexRealtimeStateArgs,
  parseExecuteGeminiVoiceToolArgs,
  parseStartCodexRealtimeArgs,
  parseStartGeminiVoiceArgs,
  parseStopCodexRealtimeArgs,
  parseStopGeminiVoiceArgs,
  parseSyncGeminiVoiceArgs,
} from "../sync/voiceCommandArgs";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { cloudSizeFieldsOf } from "../../../../desktop/src/shared/cloudTiers";
import { markExpected } from "../../../../desktop/src/shared/expectedError";
import { ctoIdentityPatchPersonOnlyFields } from "../../../../desktop/src/shared/adeActionAccess";
import { accountRepoScopeKey } from "../../../../desktop/src/shared/accountSettingsScope";
import {
  BOT_SETTING_SCOPE,
  botBrainModelIdForPreferences,
  botBrainNativeProvider,
  botBrainPreferencesUseApiKey,
  botSettingKey,
  botLookToLegacyAvatar,
  ctoBotIdFor,
} from "../../../../desktop/src/shared/botRegistry";
import { DEFAULT_API_CREDENTIAL_ID } from "../../../../desktop/src/shared/types/apiCredentials";
import {
  BOT_ASK_MAX_TEXT_CHARS,
  isBotId,
  type BotAskArgs,
  type BotAskResult,
  type BotBrain,
  type BotEvent,
  type BotHome,
  type BotId,
  type BotRegistryParse,
  type BotRegistryWrite,
  type BotsCallRequest,
  type BotStatus,
  type BotSummary,
} from "../../../../desktop/src/shared/types/bots";
import {
  isCtoNotesFile,
  normalizeCtoArchiveQuery,
  normalizeCtoRecallArgs,
  type CtoIdentity,
  type CtoModelPreferences,
} from "../../../../desktop/src/shared/types/cto";
import {
  BOTS_CALL_READ_METHODS,
  botsAdoptChatRefusal,
  botsCallRefusal,
  type BotsCallCaller,
} from "../../../../desktop/src/main/services/adeActions/actionPolicy";
import type { BotHostPort } from "../../../../desktop/src/main/services/chat/botHostPort";
import { noteSessionInputOrigin } from "../../../../desktop/src/main/services/chat/sessionInputOrigins";
import { onScreenControlChanged } from "../../../../desktop/src/main/services/cua/screenControl/screenControl";
import { isScreenControlMode } from "../../../../desktop/src/shared/types/screenControl";
import { botAskChildSessionId } from "../../../../desktop/src/main/services/chat/botAskRelay";
import { listWebhookAutomations } from "../../../../desktop/src/main/services/automations/webhookAutomationFactory";
import type { AutomationWebhookListEntry } from "../../../../desktop/src/shared/types/automations";
import type { ExternalChatScope } from "../../../../desktop/src/main/services/chat/externalChats";
import type { AgentChatService } from "../../../../desktop/src/main/services/chat/agentChatService";
import type { BotServiceSet } from "../../../../desktop/src/main/services/cto/botServices";
import type { AboutYouStoreHandle } from "../../../../desktop/src/main/services/cto/aboutYouStore";
import type { SkillShelfHandle } from "../../../../desktop/src/main/services/cto/skillShelf";
import type { CtoProjectTarget, CtoRemoteActionCall } from "../../../../desktop/src/main/services/ai/tools/ctoCrossMachine";
import type { CloudApiClient } from "../../../../desktop/src/shared/cloudApiClient";
import { pickCtoCheckout, pickLiveCheckout, type RegisteredCheckoutRank } from "../../../../desktop/src/shared/crossMachineHandoff";
import { readScheduledWorkIdentity } from "../../../../desktop/src/shared/chatActionsGuard";
import { stripHostOnlyChatMetadata } from "../../../../desktop/src/shared/chatAutoResume";
import { stripHostAuthoredMessageProvenance } from "../../../../desktop/src/main/services/chat/spawnMissionOwnership";
import { USER_ONLY_CONSENT_CARD_REFUSAL } from "../../../../desktop/src/shared/types/macDesktop";
import { nonUserConsentCardBlockReason, withRespondToInputAttribution } from "../personalChats/chatIngressGuards";
import { createSyncArtifactReads } from "../sync/syncFileRequests";
import { resolveAdeLayout } from "../../../../desktop/src/shared/adeLayout";
import { getModelById, resolveChatProviderForDescriptor } from "../../../../desktop/src/shared/modelRegistry";
import { providerSupportsLiveRedirect } from "../../../../desktop/src/shared/types/chat";
import { assertSendTaken } from "../../../../desktop/src/shared/chatQueueFull";
import { FINAL_QUEUE_REFUSAL_CODES } from "../../../../desktop/src/shared/adeCloud/chatQueue";
import { projectAttachmentsDir } from "../../../../desktop/src/shared/chatAttachmentStagingFs";
import { readScopedImageDataUrl, saveImageTempAttachment } from "../imageAttachment";
import { declaresImage, saveFileTempAttachment } from "../personalChats/personalChatScope";
import { CLOUD_BOT_COMPUTER_GONE_CODE } from "../../../../account-directory/src/cloud/contract";
import { writeFileAtomic } from "../../../../desktop/src/main/services/state/durableFile";
import { botComputerScreenOf, type BotComputerScreen, type BotComputerSeat } from "../../../../desktop/src/shared/botScreen";
import { BOTS_SCOPE_PROJECT_ID } from "./botsScopeRouting";
import type { MovedScoutFiles } from "./botScope";
import { isScoutTurnStart } from "../power/cloudMoveMark";
import type { BotRegistryStore } from "./botRegistryStore";
import { projectCtoBotId } from "./botMigration";
import { createBotComputerReleaser } from "./botComputerRelease";
import { createBotDeferredQueue, type DeferredAsk, type DeferredAttempt } from "./botDeferredQueue";
import { createBotStatusThrottle } from "./botStatusThrottle";
import { adoptChatAsBot, BotAdoptError } from "./botAdoptChat";
import { createBotPushes, type BotNotifyResult, type BotPushNotice } from "./botPush";
import { createBotTexting, type BotTextingDeps, type ScoutTextingSetupResult } from "./botTexting";
import type { ScoutTextingReport } from "../../../../desktop/src/shared/scoutTexting";
import { proveCloudBotConversationSafe, transferMovedBotTranscript, type BotTranscriptImportSink } from "./botTranscriptTransfer";
import { resolveBotsStateRoot, resolveMachineAdeLayout } from "../projects/machineLayout";
import type { BotsSyncHost } from "../sync/botRemoteCommands";
import { botMemoryRoot } from "../../../../desktop/src/main/services/cto/botServices";
import type { CtoAccountCopy, CtoAdoptFromHomeHint } from "../../../../desktop/src/shared/ctoAccountCopy";
import type { CtoConversationImportResult } from "../../../../desktop/src/main/services/cto/ctoAccountCopyService";
import { botNoticeLine } from "../../../../desktop/src/shared/botPush";
import { customNotificationProblem } from "../../../../desktop/src/shared/types/attention";
import type { PrSummary } from "../../../../desktop/src/shared/types/prs";
import { PROOF_LISTING_ARTIFACT_FILTER, type ComputerUseArtifactView } from "../../../../desktop/src/shared/types/computerUseArtifacts";

type Logger = {
  info: (event: string, meta?: Record<string, unknown>) => void;
  warn: (event: string, meta?: Record<string, unknown>) => void;
};

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/** `chat.listOutputs`: proof is read per chat, and the newest children are the ones worth a read (the CTO Library's numbers). */
const OUTPUT_PROOF_CHILD_CAP = 12;
const OUTPUT_PROOF_PER_CHAT = 12;
/** A chat push for a scout with no chat yet looks its chat id up at most this often. */
const CHAT_PUSH_LOOKUP_GAP_MS = 2_000;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** A refusal `bots.call` answers with a stable code (`data.code` on the wire). */
export class BotCallError extends Error {
  constructor(message: string, readonly code: string, readonly kind: "policy" | "role" | "params" | "route" = "route") {
    super(message);
    this.name = "BotCallError";
    if (code === "no_session" || code === "bot_deleted" || code === "bot_not_hosted_here" || code === "not_found") {
      markExpected(this, "user");
    }
  }
}

/* ── What the router needs from the brain ── */

/** The bots scope as the router uses it (`botScope.ts`). */
export type BotsScopeHandle = {
  /** Boots the bots scope when needed and hosts the scout there (its services and its chat). */
  hostScout(botId: BotId): Promise<{ runtime: AdeRuntime; set: BotServiceSet }>;
  /** The booted runtime, or null; never boots. */
  bootedRuntime(): Promise<AdeRuntime | null>;
  /** The lane the bots scope's chats run on. */
  laneId(runtime: AdeRuntime): Promise<string>;
  /** The runtime, booting it when needed (a plain chat made a scout lands there before its rows). */
  runtimeForDelivery?(): Promise<AdeRuntime>;
  /** What a move brought here for a scout whose home isn't this computer yet. */
  openMoved?(botId: BotId): Promise<MovedScoutFiles>;
};

type ProjectRecordLike = { projectId: string; rootPath: string; displayName: string; gitOriginUrl: string | null; lastOpenedAt: number }
  & Pick<RegisteredCheckoutRank, "catalogVisibility" | "isMain" | "holdsCto">;
type ScopeLike = { runtime: AdeRuntime };
type MachineCallLike = (input: {
  machine: string;
  scope: { kind: "machine" };
  method: string;
  params?: Record<string, unknown>;
  caller: { chatSessionId: string | null; permissionLevel?: string | null };
  wake?: boolean;
  timeoutMs?: number;
}) => Promise<{ result: unknown }>;
type AccountMachineLike = { machineKey: string; deviceId: string | null; name: string | null; customName?: string | null; online: boolean };

export type BotHostRouterDeps = {
  registry: BotRegistryStore;
  projects: {
    list(): ProjectRecordLike[];
    /** Saves which folder a repository's CTO lives in (`ProjectRecord.holdsCto`). */
    setHoldsCto?: (links: Array<{ projectId: string; holdsCto: boolean }>) => void;
    /** True when the folder is deleted (not when its drive isn't connected). */
    folderGone?: (record: { rootPath: string }) => Promise<boolean>;
    /** True when the CTO of this folder has saved notes: a person has worked with it. */
    hasCtoNotes?: (record: { rootPath: string }) => boolean;
  };
  scopes: { get(projectId: string): Promise<ScopeLike>; getIfBooted(projectId: string): Promise<ScopeLike> | null };
  botsScope: () => BotsScopeHandle | null;
  localDeviceId: () => string | null;
  localMachineKey: () => string | null;
  /** This computer's name in DAEX (its sync device record's), as a home names it. */
  localMachineName?: () => Promise<string | null>;
  /** This computer's DAEX Cloud instance id, when it is one. */
  cloudInstanceId: () => string | null;
  /** `crossScopeChats` (the brain's outbox): records an ask's waiting parent, and finds which scope a chat is in. */
  crossScopeChats: () => {
    recordRemoteChild(record: {
      parentChatSessionId: string;
      parentScope: ExternalChatScope | null;
      childSessionId: string;
      machineKey: string;
      machineName: string;
      wakeToken: string;
    }): void;
    locateChat(
      sessionId: string,
      options: { boot: boolean; hint?: ExternalChatScope | null },
    ): Promise<{ scope: ExternalChatScope; runtime?: AdeRuntime } | null>;
    findChat?(sessionId: string): Promise<ExternalChatScope | null>;
    runtimesForParentChildren(parentSessionId: string): Promise<AdeRuntime[]>;
    rebindRemoteChildrenParent?(fromParentSessionId: string, toParentSessionId: string, toScope: ExternalChatScope | null): number;
  } | null;
  /** The agents' machine bridge: `machines.call` and the account's machine list. */
  machineBridge: () => Promise<{ call: MachineCallLike; listAccountMachines(): Promise<AccountMachineLike[]> } | null>;
  cloudApi: () => Promise<CloudApiClient | null>;
  serverVersion: string;
  /** This computer is signed in to the account (a plain chat made a scout needs it). Absent: the registry's word. */
  signedIn?: () => boolean;
  /**
   * Sends one push to the account's phones (the relay's account notify), for
   * a scout hosted here that needs the person or used the notify tool
   * (`botPush.ts`). Absent or null: no push.
   */
  sendPush?: ((notice: BotPushNotice) => Promise<unknown>) | null;
  /** Why no scout's turn may start here now: DAEX Cloud moves this computer to a new one (`cloudMoveSendRefusal`). Null: none does. */
  moveRefusal?: () => Error | null;
  /** True while a move has brought scouts' files here whose homes aren't written yet (`cloudScoutsArriving`). */
  scoutsArriving?: () => boolean;
  /** What texting a scout from Messages needs (`botTexting.ts`). Absent: no scout here takes texts. */
  texts?: Pick<BotTextingDeps, "readAccountToken" | "relayBaseUrl" | "fetchImpl" | "logger">;
  /** `<ADE home>/bots`: the asks waiting for a new DAEX Cloud computer are kept here. */
  stateDir: string;
  logger: Logger;
  now?: () => number;
};

/** Where one scout lives, as this brain sees it now. */
export type BotResolution =
  | { kind: "local"; host: "project"; projectId: string; bot: BotSummary | null }
  | { kind: "local"; host: "bots"; bot: BotSummary }
  | { kind: "machine"; bot: BotSummary; home: Extract<BotHome, { kind: "machine" }> }
  | { kind: "cloud"; bot: BotSummary; home: Extract<BotHome, { kind: "cloud" }> }
  | { kind: "no_home"; bot: BotSummary }
  | { kind: "deleted"; botId: BotId }
  | { kind: "unknown"; botId: BotId };

type ScoutEnsureArgs = Parameters<AgentChatService["ensureIdentitySession"]>[0];

/** One scout hosted here, as a call needs it. */
type LocalHost = {
  runtime: AdeRuntime;
  chat: AgentChatService;
  set: Pick<BotServiceSet, "state" | "memory" | "accountCopy">;
  laneId: () => Promise<string>;
  host: "project" | "bots";
  /** The runtime's id a client addresses it by (the project's registry id, or the bots scope's). */
  projectId: string;
};

/** `bots.subscribeEvents`'s listener. */
export type BotEventListener = (event: BotEvent) => void;

/** What the home last saw of each scout's model (`syncBrain`), in the router's state folder. */
const BRAIN_MIRROR_FILE = "brain-mirror.json";

/** A queue message id the server takes (1 to 64 of `A-Za-z0-9_-`), the same for every resend of one ask. */
function queueMessageId(ask: Pick<BotAskArgs, "botId" | "requestId">): string {
  return `botask_${createHash("sha256").update(`${ask.botId}\u0000${ask.requestId}`).digest("hex").slice(0, 40)}`;
}

function machineLabel(machine: AccountMachineLike | null, fallback: string): string {
  return machine?.customName?.trim() || machine?.name?.trim() || fallback;
}

function requiredArg(args: Record<string, unknown>, key: string, method: string): string {
  const value = typeof args[key] === "string" ? (args[key] as string).trim() : "";
  if (!value) throw new BotCallError(`bots.chat.${method} needs ${key}.`, "invalid_params", "params");
  return value;
}

const METHOD_PATTERN = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)?$/;

/** The request as sent on the wire, or a plain refusal. */
export function readBotsCallParams(raw: unknown): BotsCallRequest {
  if (!isRecord(raw)) throw new BotCallError(`That isn't a call to a ${BRAND.BOT_NOUN}.`, "invalid_params", "params");
  const botId = typeof raw.botId === "string" ? raw.botId.trim() : "";
  const method = typeof raw.method === "string" ? raw.method.trim() : "";
  if (!isBotId(botId)) throw new BotCallError(`That isn't a ${BRAND.BOT_NOUN}'s id.`, "invalid_params", "params");
  if (!METHOD_PATTERN.test(method)) throw new BotCallError(`bots.call needs a method (got ${JSON.stringify(method)}).`, "invalid_params", "params");
  return { botId, method: method as BotsCallRequest["method"], args: raw.args };
}

function isReadMethod(method: string): boolean {
  return (BOTS_CALL_READ_METHODS as readonly string[]).includes(method);
}

async function primaryLaneId(runtime: AdeRuntime): Promise<string> {
  const lanes = await runtime.laneService.list({ includeArchived: false, includeStatus: false });
  const primary = lanes.find((lane) => lane.laneType === "primary") ?? lanes[0];
  if (!primary) throw new Error(`No lane is available to host the ${BRAND.BOT_NOUN}'s chat.`);
  return primary.id;
}

/**
 * A caller's message args without anything only DAEX itself may stamp: the
 * host-authored provenance (`sentBy`, a scout's reply, mission ownership) and
 * the host-only resume markers, as `personalChats.call` strips them.
 */
function untrustedArgs(args: Record<string, unknown>): Record<string, unknown> {
  const { runtimeActor: _actor, inputOrigin: _noted, metadata, ...rest } = args;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return rest;
  const sanitized: Record<string, unknown> = { ...(metadata as Record<string, unknown>) };
  stripHostAuthoredMessageProvenance(sanitized);
  const stripped = stripHostOnlyChatMetadata(sanitized);
  return stripped ? { ...rest, metadata: stripped } : rest;
}

/**
 * A card only the person may answer (the Mac Desktop lease, the shared seat,
 * DAEX Cloud approvals, secrets, integrations, MCP servers, settings) is
 * answered over `bots.call` only by the person's own client, never an agent.
 */
function refuseUserOnlyConsentCard(chat: AgentChatService, sessionId: string, args: Record<string, unknown>, caller: LocalCaller): void {
  const blocked = nonUserConsentCardBlockReason(chat, sessionId, args, caller.userClient);
  if (blocked === "missing_item_id") throw new BotCallError("bots.chat card answer needs itemId.", "invalid_params", "params");
  if (blocked === "user_only") throw new BotCallError(USER_ONLY_CONSENT_CARD_REFUSAL, "user_only", "policy");
}

export type BotHostRouter = ReturnType<typeof createBotHostRouter>;

/**
 * The request id a scout-made scout's job travels under as its maker's ask
 * (one per scout: a resend is the same ask). Only a dedupe key: an ask with
 * it is an ask like any other, never the person's message.
 */
export const botStartRequestId = (botId: BotId): string => `start-${botId}`;

/** The account queue's message id for a person's queued start message to a new cloud scout (deterministic per message). */
function personStartMessageId(botId: BotId, requestId?: string | null): string {
  const key = requestId && requestId !== `personstart-${botId}` ? `${botId}:${requestId}` : botId;
  return `personstart_${createHash("sha256").update(key).digest("hex").slice(0, 40)}`;
}

/** Who a `bots.call` came from, as far as the router needs: the person's own client or not. */
type LocalCaller = { userClient: boolean; thisDesktop?: boolean };
const AGENT_CALLER: LocalCaller = { userClient: false };

/**
 * Where the person is who sent this. Only the DAEX app of this computer says
 * "here"; a message from anyone else makes it unknown again.
 */
function noteSender(sessionId: string, args: Record<string, unknown>, caller: LocalCaller): void {
  noteSessionInputOrigin(sessionId, caller.thisDesktop ? args.inputOrigin : null);
}

/** The person's own client sent this text: a `@cloud:` tag in it is their yes. */
function expectTyped(chat: AgentChatService, sessionId: string, args: Record<string, unknown>, caller: LocalCaller): void {
  const text = typeof args.displayText === "string" ? args.displayText : args.text;
  if (!caller.userClient || typeof text !== "string") return;
  chat.expectPersonCloudTags?.({ sessionId, text, ...(typeof args.clientSendId === "string" ? { clientSendId: args.clientSendId } : {}) });
}

export function createBotHostRouter(deps: BotHostRouterDeps) {
  const { registry, logger } = deps;
  const now = deps.now ?? Date.now;
  const listeners = new Set<BotEventListener>();
  let disposed = false;

  const emit = (event: BotEvent): void => {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch (error) {
        logger.warn("bots.event_listener_failed", { error: errorText(error) });
      }
    }
  };

  // What a Scout here does on this computer's screen. Only this computer's windows need it.
  const stopScreenControl = onScreenControlChanged((event) => emit({ kind: "screen", ...event }));

  /* ── Resolve ── */

  const homeIsHere = (home: BotHome | null): boolean => {
    if (!home) return false;
    const deviceId = deps.localDeviceId();
    if (deviceId && home.deviceId === deviceId) return true;
    // A home recorded with the stable machine key still belongs here when
    // sync has no device id or has rotated it. Display names are not unique.
    const machineKey = deps.localMachineKey();
    if (home.kind === "machine") return Boolean(machineKey && home.deviceId === machineKey);
    const instanceId = deps.cloudInstanceId();
    return Boolean((instanceId && home.instanceId === instanceId) || (machineKey && home.machineKey === machineKey));
  };

  /** Every checkout here of the repository a project's CTO is for; none for any other scout. */
  const ctoFoldersOf = (botId: BotId, bot: BotSummary | null): ProjectRecordLike[] => {
    if (!botId.startsWith("cto_")) return [];
    const deviceId = deps.localDeviceId();
    let records: ProjectRecordLike[];
    try {
      records = deps.projects.list();
    } catch {
      return [];
    }
    const wantedScope = accountRepoScopeKey(bot?.project?.origin ?? null);
    const wantedId = registry.canonicalId(botId);
    return records.filter((record) => {
      if (wantedScope && accountRepoScopeKey(record.gitOriginUrl) === wantedScope) return true;
      // A checkout at another address of a renamed repository has the same CTO.
      const id = projectCtoBotId({ origin: record.gitOriginUrl, deviceId, projectId: record.projectId });
      return id !== null && registry.canonicalId(id) === wantedId;
    });
  };

  /**
   * The folder of `folders` the CTO lives in. Until one is marked: the main
   * folder, unless only another folder's CTO has notes (a CTO a person has
   * worked with never loses to an empty one).
   */
  const ctoHomeOf = (folders: readonly ProjectRecordLike[]): ProjectRecordLike | null => {
    const home = pickCtoCheckout(folders);
    const hasNotes = deps.projects.hasCtoNotes;
    if (!home || home.holdsCto || folders.length < 2 || !hasNotes || hasNotes(home)) return home;
    return pickLiveCheckout(folders.filter(hasNotes)) ?? home;
  };

  /**
   * The one folder here a project's CTO lives in, whichever of the
   * repository's folders is open: two folders would be two CTOs. Null for any
   * other scout, or with no checkout here.
   */
  const localProjectOf = (botId: BotId, bot: BotSummary | null): ProjectRecordLike | null =>
    ctoHomeOf(ctoFoldersOf(botId, bot));

  /** The folder a project's CTO lives in when it is not this one: this one runs no CTO. */
  const ctoInOtherFolder = (botId: BotId, projectId: string): { rootPath: string } | null => {
    const folders = ctoFoldersOf(botId, registry.get(botId));
    if (!folders.some((folder) => folder.projectId === projectId)) return null;
    const home = ctoHomeOf(folders);
    return home && home.projectId !== projectId ? { rootPath: home.rootPath } : null;
  };

  /**
   * A folder of the repository opened: saves the folder its CTO lives in, so
   * it stays there when another folder becomes the main one. This folder takes
   * the CTO over only when that one was deleted.
   */
  const claimCtoFolder = async (botId: BotId, projectId: string): Promise<void> => {
    const folders = ctoFoldersOf(botId, registry.get(botId));
    const own = folders.find((folder) => folder.projectId === projectId);
    const home = ctoHomeOf(folders);
    if (!own || !home) return;
    const next = home !== own && await deps.projects.folderGone?.(home) ? own : home;
    if (next.holdsCto) return;
    // Another of its folders, opened at the same time, can have taken it over meanwhile.
    if (ctoHomeOf(ctoFoldersOf(botId, registry.get(botId)))?.projectId !== home.projectId) return;
    deps.projects.setHoldsCto?.(folders.map((folder) => ({ projectId: folder.projectId, holdsCto: folder === next })));
  };

  /** A client on an older build may still name a renamed repository's CTO by another address's id. */
  const withOwnId = <T extends { botId: BotId }>(named: T): T => {
    const botId = registry.canonicalId(named.botId);
    return botId === named.botId ? named : { ...named, botId };
  };

  const resolve = (botId: BotId): BotResolution => {
    if (registry.isDeleted(botId)) return { kind: "deleted", botId };
    const bot = registry.get(botId);
    if (!bot) {
      // A project CTO whose rows are not on the account yet (signed out, or
      // the migration has not run): its checkout here still hosts it.
      const project = localProjectOf(botId, null);
      return project ? { kind: "local", host: "project", projectId: project.projectId, bot: null } : { kind: "unknown", botId };
    }
    const home = bot.home;
    if (!home || homeIsHere(home)) {
      const project = localProjectOf(botId, bot);
      if (project) return { kind: "local", host: "project", projectId: project.projectId, bot };
      if (!home) return { kind: "no_home", bot };
      return { kind: "local", host: "bots", bot };
    }
    return home.kind === "machine" ? { kind: "machine", bot, home } : { kind: "cloud", bot, home };
  };

  const describeHome = (resolution: BotResolution): string => {
    switch (resolution.kind) {
      case "machine": return resolution.home.name;
      case "cloud": return resolution.home.name?.trim() || BRAND.CLOUD_NAME;
      default: return "another computer";
    }
  };

  /** The scout's services and chat on this machine, booting its runtime when needed. */
  const localHost = async (botId: BotId, resolution: Extract<BotResolution, { kind: "local" }>): Promise<LocalHost> => {
    if (resolution.host === "project") {
      const { runtime } = await deps.scopes.get(resolution.projectId);
      const chat = runtime.agentChatService;
      if (!chat) throw new BotCallError(`This project's chat service isn't running, so its ${BRAND.BOT_NOUN} can't answer.`, "unavailable");
      const set = runtime.botServices?.get(botId) ?? null;
      return {
        runtime,
        chat,
        set: set ?? {
          state: runtime.ctoStateService,
          memory: runtime.ctoMemoryService ?? (null as never),
          accountCopy: runtime.ctoAccountCopyService ?? null,
        },
        laneId: () => primaryLaneId(runtime),
        host: "project",
        projectId: resolution.projectId,
      };
    }
    const scope = deps.botsScope();
    if (!scope) throw new BotCallError(`This computer has no ${BRAND.BOTS_NAME} host.`, "unavailable");
    const { runtime, set } = await scope.hostScout(botId);
    const chat = runtime.agentChatService;
    if (!chat) throw new BotCallError(`The ${BRAND.BOTS_NOUN}' chat service isn't running here.`, "unavailable");
    return { runtime, chat, set, laneId: () => scope.laneId(runtime), host: "bots", projectId: BOTS_SCOPE_PROJECT_ID };
  };

  /* ── One method on a scout hosted here ── */

  /**
   * The screen the scout has open, or null. In the bots scope it is the
   * scout's own (keyed by its id); a project's CTO acts on its lane's. Read
   * from what the seat service already holds: with no display it touches
   * nothing (no helper is started, no screen made).
   */
  const scoutSeat = (botId: BotId, host: LocalHost, chatLaneId: string | null): BotComputerSeat | null => {
    if (host.host === "bots") return { ownerId: botId, ownerKind: "bot", projectId: host.projectId };
    return chatLaneId ? { ownerId: chatLaneId, ownerKind: "lane", projectId: host.projectId } : null;
  };

  const scoutScreen = async (botId: BotId, host: LocalHost, owner: BotComputerSeat | null): Promise<BotComputerScreen | null> => {
    const seat = host.runtime.macDesktopService ?? null;
    if (!seat || !owner || !seat.hasDisplaySync(owner.ownerId)) return null;
    const status = await seat.getStatus({ laneId: owner.ownerId }).catch((error) => {
      deps.logger.warn("bots.screen_status_failed", { botId, error: errorText(error) });
      return null;
    });
    return botComputerScreenOf(status, owner);
  };

  const hostPreferences = (host: LocalHost): CtoModelPreferences | null => {
    try {
      return host.set.state.getIdentity().modelPreferences ?? null;
    } catch {
      return null;
    }
  };

  /**
   * Whether this scout's effective route uses the native default stored key.
   * Identity preferences win when they name the same model as the launch: a
   * registry row still carrying `useApiKey` after a local switch away from the
   * key (or missing it right after a switch to it) must not resurrect the old
   * route. With no matching local pick, the stored brain row decides.
   */
  const launchUsesApiKey = (botId: BotId, host: LocalHost, requestedModelId?: string | null): boolean => {
    const brain = registry.get(botId)?.brain ?? null;
    const prefs = hostPreferences(host);
    const prefsModelId = prefs?.modelId?.trim() || null;
    const brainModelId = brain?.modelId?.trim() || null;
    const launchModelId = requestedModelId?.trim() || prefsModelId || brainModelId;
    if (!launchModelId || botBrainNativeProvider(launchModelId) === null) return false;
    if (requestedModelId?.trim()) {
      if (prefsModelId === launchModelId) return botBrainPreferencesUseApiKey(prefs);
      if (brainModelId === launchModelId) return brain?.useApiKey === true && botBrainNativeProvider(brainModelId) !== null;
      return false;
    }
    if (prefsModelId) return botBrainPreferencesUseApiKey(prefs);
    return brain?.useApiKey === true && botBrainNativeProvider(brainModelId) !== null;
  };

  /** The scout's chat id, made when it has none (`ensureIdentitySession` is serialized per scout). */
  const scoutSessionId = async (botId: BotId, host: LocalHost, options: { create: boolean }): Promise<string | null> => {
    const existing = (await host.chat.listBotSessions(botId))[0]?.sessionId ?? null;
    if (existing || !options.create) return existing;
    const ensureArgs: ScoutEnsureArgs = {
      identityKey: "cto",
      botId,
      laneId: await host.laneId(),
      permissionMode: "full-auto",
      ...(launchUsesApiKey(botId, host) ? { credentialId: DEFAULT_API_CREDENTIAL_ID } : {}),
    };
    const session = await host.chat.ensureIdentitySession(ensureArgs);
    return session.id;
  };

  const requireSessionId = async (botId: BotId, host: LocalHost): Promise<string> => {
    const id = await scoutSessionId(botId, host, { create: false });
    if (!id) throw new BotCallError(`This ${BRAND.BOT_NOUN} has no chat yet. Open it once to start one.`, "no_session");
    return id;
  };

  /**
   * The event triggers (webhook automations) that ring this scout's own chat,
   * from its home's automations. Empty when the scout has no chat yet or the
   * home runs no automations.
   */
  const scoutEventTriggers = async (botId: BotId, host: LocalHost): Promise<AutomationWebhookListEntry[]> => {
    const sessionId = await scoutSessionId(botId, host, { create: false });
    const automations = host.runtime.automationService;
    const webhooks = host.runtime.automationIngressService?.webhooks;
    if (!sessionId || !automations || !webhooks) return [];
    const entries = await listWebhookAutomations({
      rules: automations.list(),
      webhooks,
      projectSecrets: host.runtime.projectSecretService,
    });
    return entries.filter((entry) => entry.chatSessionId === sessionId);
  };

  /** One of this scout's own triggers, by rule id: the methods below never reach another chat's rules. */
  /** One of the scout's own triggers, with the services that change it. */
  const requireScoutTrigger = async (botId: BotId, host: LocalHost, ruleId: string) => {
    const automations = host.runtime.automationService;
    const webhooks = host.runtime.automationIngressService?.webhooks;
    const entry = (await scoutEventTriggers(botId, host)).find((candidate) => candidate.ruleId === ruleId);
    // No services means no triggers were listed, so this also covers them.
    if (!entry || !automations || !webhooks) throw new BotCallError(`That trigger doesn't ring this ${BRAND.BOT_NOUN}'s chat.`, "refused", "policy");
    return { entry, automations, webhooks };
  };

  const memoryOf = (host: LocalHost) => {
    if (!host.set.memory) throw new BotCallError(`This ${BRAND.BOT_NOUN}'s memory isn't available here.`, "unavailable");
    return host.set.memory;
  };

  const runLocal = async (botId: BotId, host: LocalHost, method: string, rawArgs: unknown, caller: LocalCaller): Promise<unknown> => {
    // On every way in (a paired app, sync, an agent here): the move would cut the turn.
    const moving = isScoutTurnStart(method) ? deps.moveRefusal?.() : null;
    if (moving) throw moving;
    const args = isRecord(rawArgs) ? rawArgs : {};
    const text = (key: string): string | null => (typeof args[key] === "string" && (args[key] as string).trim() ? (args[key] as string).trim() : null);
    const required = (key: string): string => {
      const value = text(key);
      if (!value) throw new BotCallError(`bots.${method} needs ${key}.`, "invalid_params", "params");
      return value;
    };
    switch (method) {
      case "ensureSession": {
        const modelId = text("modelId");
        const ensureArgs: ScoutEnsureArgs = {
          identityKey: "cto",
          botId,
          laneId: await host.laneId(),
          modelId,
          reasoningEffort: text("reasoningEffort"),
          ...(launchUsesApiKey(botId, host, modelId) ? { credentialId: DEFAULT_API_CREDENTIAL_ID } : {}),
          permissionMode: "full-auto",
        };
        const session = await host.chat.ensureIdentitySession(ensureArgs);
        return (await host.chat.getSessionSummary(session.id)) ?? session;
      }
      case "getState":
        return host.set.state.getSnapshot();
      case "updateIdentity": {
        const raw = isRecord(args.patch) ? (args.patch as Partial<CtoIdentity>) : {};
        // The instructions, persona and voice are the person's alone, on this
        // route too (see `CTO_IDENTITY_PERSON_ONLY_FIELDS`). The switch is dropped below.
        const personOnly = ctoIdentityPatchPersonOnlyFields(raw).filter((field) => field !== "crossMachineEnabled");
        if (!caller.userClient && personOnly.length) {
          throw new BotCallError(`Only the user can change ${personOnly.join(", ")} (the ${BRAND.BOT_NOUN}'s settings).`, "policy_refused", "policy");
        }
        // The cross-machine switch is the desktop's alone (see `CtoIdentity`).
        const { crossMachineEnabled: _enabled, ...patch } = raw;
        // A scout's name lives in the registry (its identity reads it from
        // there): a rename here is a registry write, which every screen sees.
        const bot = registry.get(botId);
        const name = typeof patch.name === "string" ? patch.name.trim() : "";
        if ((bot?.kind === "bot" || bot?.kind === "cto") && name && name !== bot.name) {
          await registry.write([{
            part: "bot",
            botId,
            value: {
              v: 1,
              id: bot.id,
              kind: bot.kind,
              name,
              look: bot.look,
              ...(bot.personality ? { personality: bot.personality } : {}),
              createdAt: bot.createdAt,
              createdBy: bot.createdBy,
            },
          }]);
        }
        return host.set.state.updateIdentity(patch);
      }
      case "getMemory":
        return await memoryOf(host).getReconciledSnapshot();
      case "updateNotes": {
        const scope = isCtoNotesFile(args.scope) ? args.scope : null;
        if (!scope) throw new BotCallError("bots.updateNotes needs scope: project, user or rules.", "invalid_params", "params");
        if (typeof args.text !== "string") throw new BotCallError("bots.updateNotes needs text.", "invalid_params", "params");
        memoryOf(host).writeNotes(scope, args.text, { baseHash: typeof args.baseHash === "string" ? args.baseHash : null });
        return memoryOf(host).getSnapshot();
      }
      case "updateOpenWork": {
        const op = args.op;
        if (op === "add") {
          const owner = args.owner === "user" || args.owner === "cto" ? args.owner : undefined;
          memoryOf(host).updateOpenWork({ op, text: required("text"), ...(owner ? { owner } : {}) });
        } else if (op === "complete" || op === "reopen" || op === "remove") {
          memoryOf(host).updateOpenWork({ op, id: required("id") });
        } else {
          throw new BotCallError("bots.updateOpenWork needs op: add, complete, reopen or remove.", "invalid_params", "params");
        }
        return await memoryOf(host).getReconciledSnapshot();
      }
      case "getSkill":
        return memoryOf(host).readSkill(required("name"));
      case "writeSkill": {
        if (typeof args.text !== "string") throw new BotCallError("bots.writeSkill needs text.", "invalid_params", "params");
        const skill = memoryOf(host).writeSkillText({
          name: required("name"),
          text: args.text,
          baseHash: typeof args.baseHash === "string" ? args.baseHash : null,
        });
        return { ...memoryOf(host).getSnapshot(), skill };
      }
      case "deleteSkill": {
        const result = memoryOf(host).deleteSkillAsPerson(required("name"));
        if (!result.ok) throw new BotCallError(result.error, "refused");
        return memoryOf(host).getSnapshot();
      }
      case "undoLearned":
        return await host.chat.undoCtoLearned({ learnId: required("learnId"), changeId: required("changeId") }, { botId });
      case "tidyMemory":
        return await host.chat.tidyCtoMemory({ consolidate: args.consolidate === true, trigger: "person" }, { botId });
      case "listEventTriggers":
        return await scoutEventTriggers(botId, host);
      case "setEventTriggerEnabled": {
        const { entry, automations } = await requireScoutTrigger(botId, host, required("ruleId"));
        if (typeof args.enabled !== "boolean") throw new BotCallError("bots.setEventTriggerEnabled needs enabled.", "invalid_params", "params");
        automations.toggle({ id: entry.ruleId, enabled: args.enabled });
        return await scoutEventTriggers(botId, host);
      }
      case "testEventTrigger": {
        const { entry, webhooks } = await requireScoutTrigger(botId, host, required("ruleId"));
        return await webhooks.sendTest({ hookId: entry.hookId });
      }
      case "deleteEventTrigger": {
        // Person-only (`BOTS_CALL_PERSON_ONLY_METHODS`): deleting retires the URL.
        const { entry, automations } = await requireScoutTrigger(botId, host, required("ruleId"));
        automations.deleteRule({ id: entry.ruleId });
        return await scoutEventTriggers(botId, host);
      }
      case "searchMemoryArchive":
        return memoryOf(host).searchArchive(normalizeCtoArchiveQuery(args));
      case "recallArchivedNote":
        memoryOf(host).recallArchivedForUser(normalizeCtoRecallArgs(args));
        return memoryOf(host).getSnapshot();
      case "refreshContext":
        return await host.chat.refreshCtoContext(botId);
      case "previewSystemPrompt": {
        const override = isRecord(args.identityOverride) ? (args.identityOverride as Partial<CtoIdentity>) : undefined;
        return host.set.state.previewSystemPrompt(override);
      }
      case "getNeeds":
        return await host.chat.getCtoNeeds({ botId });
      case "getAttention":
        return await host.chat.getBotAttention(botId);
      case "adoptAccountCopy": {
        const copy = host.set.accountCopy;
        if (!copy || !("adopt" in copy)) return { restored: false, fromName: null, savedAt: null };
        const fromHome = isRecord(args.fromHome) ? (args.fromHome as CtoAdoptFromHomeHint) : null;
        return await (copy as { adopt(args: { home?: unknown; fromHome?: CtoAdoptFromHomeHint | null }): Promise<unknown> }).adopt({
          home: args.home,
          ...(fromHome ? { fromHome } : {}),
        });
      }
      case "flushAccountCopy": {
        const copy = host.set.accountCopy;
        if (!copy || !("save" in copy)) return { flushed: false };
        await (copy as { save(reason: string): Promise<void> }).save("move_out");
        return { flushed: true };
      }
      case "computerView": {
        // What the scout already has open; starts nothing.
        const sessionId = await scoutSessionId(botId, host, { create: false });
        const summary = sessionId ? await host.chat.getSessionSummary(sessionId) : null;
        const toolUse = summary && host.runtime.sessionToolUse
          ? host.runtime.sessionToolUse.forSession({
              id: summary.sessionId,
              runtimeState: (summary as { runtimeState?: string | null }).runtimeState ?? null,
              currentTurnStartedAt: summary.currentTurnStartedAt ?? null,
            }) ?? []
          : [];
        const owner = scoutSeat(botId, host, summary?.laneId ?? null);
        return {
          botId,
          sessionId,
          laneId: summary?.laneId ?? null,
          toolUse,
          owner,
          platform: process.platform,
          screen: await scoutScreen(botId, host, owner),
          // Only the app on this same computer shows its browser's own tabs, by this folder.
          ...(caller.thisDesktop ? { browserRoot: host.runtime.projectRoot } : {}),
        };
      }
      case "getScreenControl": {
        const control = host.runtime.screenControl;
        if (!control) throw new BotCallError("Screen control isn't available here.", "unavailable");
        return control.state(botId, await scoutSessionId(botId, host, { create: false }));
      }
      case "setScreenControl": {
        // Person-only by the policy, and only from this computer: the screen is the one the person looks at.
        const control = host.runtime.screenControl;
        if (!control) throw new BotCallError("Screen control isn't available here.", "unavailable");
        if (!caller.userClient || !caller.thisDesktop) {
          throw new BotCallError(`Only the ${BRAND.NAME} app on the computer this ${BRAND.BOT_NOUN} runs on can change its screen control.`, "policy_refused", "policy");
        }
        if (!isScreenControlMode(args.mode)) throw new BotCallError("bots.setScreenControl needs mode: off, teach, background, assist or drive.", "invalid_params", "params");
        return await control.set({
          botId,
          chatSessionId: await scoutSessionId(botId, host, { create: false }),
          mode: args.mode,
          inputOrigin: args.inputOrigin,
        });
      }
      case "reviewScreenControl": {
        const control = host.runtime.screenControl;
        if (!control) throw new BotCallError("Screen control isn't available here.", "unavailable");
        if (!caller.userClient || !caller.thisDesktop) {
          throw new BotCallError(`Only the ${BRAND.NAME} app on the computer this ${BRAND.BOT_NOUN} runs on can answer a screen control review.`, "policy_refused", "policy");
        }
        const decision = args.decision;
        if (decision !== "allow" && decision !== "cancel") {
          throw new BotCallError("bots.reviewScreenControl needs decision: allow or cancel.", "invalid_params", "params");
        }
        return await control.reviewDecision({
          botId,
          chatSessionId: await scoutSessionId(botId, host, { create: false }),
          decision,
          ...(typeof args.id === "string" && args.id.trim() ? { id: args.id.trim() } : {}),
        });
      }
      case "ask":
        // An ask is always an ask, whatever its request id: never the person's message.
        return await host.chat.acceptBotAsk(args as unknown as BotAskArgs);
      default:
        break;
    }
    if (method.startsWith("chat.")) return await runChatMethod(botId, host, method.slice("chat.".length), args, caller);
    throw new BotCallError(`bots.${method} isn't a call a ${BRAND.BOT_NOUN} takes.`, "unknown_method", "params");
  };

  /**
   * `chat.<name>`: the scout's own chat only. A session id in the args is
   * ignored: the call always lands on this scout's never-ending chat.
   */
  const runChatMethod = async (botId: BotId, host: LocalHost, name: string, args: Record<string, unknown>, caller: LocalCaller): Promise<unknown> => {
    if (Object.hasOwn(args, "openCodeReconnect")) {
      throw new BotCallError("OpenCode reconnect is available for project chats only.", "policy_refused", "policy");
    }
    const chat = host.chat;
    switch (name) {
      case "list":
        return await chat.listBotSessions(botId);
      case "startScout": {
        const text = typeof args.text === "string" ? args.text.trim() : "";
        if (!text) throw new BotCallError(`A new ${BRAND.BOT_NOUN}'s first message can't be empty.`, "invalid_params", "params");
        // Person-only by the policy; checked again here, since only the person's own client makes it their words.
        if (!caller.userClient) throw new BotCallError(`Only the user can give a new ${BRAND.BOT_NOUN} its first message. Ask it instead.`, "policy_refused", "policy");
        const clientSendId = typeof args.clientSendId === "string" && args.clientSendId.trim()
          ? args.clientSendId.trim().slice(0, 64)
          : null;
        const started = await startScoutHere(botId, host, text, clientSendId);
        if (started.started) noteSender(started.sessionId, args, caller);
        return started;
      }
      case "streamEvents": {
        // The `personalChats.streamEvents` drain, kept to this scout's chat:
        // cursor and `hasMore` are the buffer page's, so a poller advances past
        // other chats' events instead of reading them again.
        const cursor = typeof args.cursor === "number" && Number.isFinite(args.cursor) ? Math.max(0, Math.floor(args.cursor)) : 0;
        const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.max(1, Math.min(1000, Math.floor(args.limit))) : 100;
        const drained = host.runtime.eventBuffer.drain(cursor, limit);
        const sessionId = await scoutSessionId(botId, host, { create: false });
        return {
          ...drained,
          events: sessionId
            ? drained.events.filter((event) => event.category === "runtime" && event.payload.sessionId === sessionId)
            : [],
        };
      }
      default:
        break;
    }
    const sessionId = name === "send" || name === "steer"
      ? await scoutSessionId(botId, host, { create: true }) as string
      : await requireSessionId(botId, host);
    const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.max(1, Math.min(500, Math.floor(args.limit))) : undefined;
    switch (name) {
      case "getSummary":
        return await chat.getSessionSummary(sessionId);
      case "startCodexRealtime":
      case "getCodexRealtimeState":
      case "stopCodexRealtime": {
        // The caller can supply an offer, never choose a different chat on this home.
        if (!caller.userClient) throw new BotCallError("Voice requires the user's client.", "policy_refused", "policy");
        if (name === "startCodexRealtime") {
          return await chat.startCodexRealtime(parseStartCodexRealtimeArgs(sessionId, args));
        }
        return name === "getCodexRealtimeState"
          ? chat.getCodexRealtimeState(parseCodexRealtimeStateArgs(sessionId, args))
          : await chat.stopCodexRealtime(parseStopCodexRealtimeArgs(sessionId, args));
      }
      case "startGeminiVoice":
      case "executeGeminiVoiceTool":
      case "syncGeminiVoiceState":
      case "stopGeminiVoice": {
        if (!caller.userClient) throw new BotCallError("Voice requires the user's client.", "policy_refused", "policy");
        if (name === "startGeminiVoice") {
          return await chat.startGeminiVoice(parseStartGeminiVoiceArgs(sessionId, args));
        }
        if (name === "executeGeminiVoiceTool") {
          return await chat.executeGeminiVoiceTool(parseExecuteGeminiVoiceToolArgs(sessionId, args));
        }
        if (name === "syncGeminiVoiceState") {
          return chat.syncGeminiVoiceState(parseSyncGeminiVoiceArgs(sessionId, args));
        }
        return await chat.stopGeminiVoice(parseStopGeminiVoiceArgs(sessionId, args));
      }
      case "read":
        return await chat.readTranscript(sessionId, limit, typeof args.since === "string" ? args.since : undefined);
      case "getTranscript":
        return await chat.getChatTranscript({ sessionId, ...(limit ? { limit } : {}) });
      case "getEventHistory":
        return await chat.getChatEventHistory(sessionId, {
          ...(args.includeLeadingMessage === true ? { includeLeadingMessage: true } : {}),
          ...(typeof args.maxEvents === "number" ? { maxEvents: args.maxEvents } : {}),
          ...(typeof args.maxBytes === "number" ? { maxBytes: args.maxBytes } : {}),
        });
      case "getEventHistoryPage":
        return await chat.getChatEventHistoryPage(sessionId, {
          beforeOffset: Number(args.beforeOffset),
          ...(typeof args.beforeSequence === "number" ? { beforeSequence: args.beforeSequence } : {}),
          ...(typeof args.maxBytes === "number" ? { maxBytes: args.maxBytes } : {}),
        } as Parameters<AgentChatService["getChatEventHistoryPage"]>[1]);
      case "pendingInputs":
        return chat.listPendingInputs({ sessionId });
      case "models":
        return await chat.getAvailableModels({ ...(typeof args.provider === "string" ? { provider: args.provider as never } : {}) });
      case "modelCatalog":
        return await chat.getModelCatalog(args as never);
      case "slashCommands":
        return await chat.getSlashCommands({ sessionId, laneId: await host.laneId() } as never);
      case "send":
        noteSender(sessionId, args, caller);
        expectTyped(chat, sessionId, args, caller);
        // A turn may have started since the caller last looked: the message then joins it, as `chat.send` does.
        return await chat.sendMessage({ ...fromCaller(untrustedArgs(args), caller), sessionId } as never, { routeActiveToSteer: true });
      case "steer":
        noteSender(sessionId, args, caller);
        expectTyped(chat, sessionId, args, caller);
        return await chat.steer({ ...fromCaller(untrustedArgs(args), caller), sessionId } as never);
      case "interrupt":
        return await chat.interrupt({ sessionId } as never);
      case "cancelSteer":
        return await chat.cancelSteer({ ...args, sessionId } as never);
      case "editSteer":
        return await chat.editSteer({ ...args, sessionId } as never);
      case "approve":
        refuseUserOnlyConsentCard(chat, sessionId, args, caller);
        return await chat.approveToolUse({ ...args, sessionId } as never);
      case "respondToInput": {
        refuseUserOnlyConsentCard(chat, sessionId, args, caller);
        return await chat.respondToInput({
          ...withRespondToInputAttribution(args, caller.userClient),
          sessionId,
        } as never);
      }
      case "updateSession":
        return await chat.updateSession({ ...untrustedArgs(args), sessionId } as never);
      case "moveSteer":
        return await chat.moveSteer({ ...args, sessionId } as never);
      case "dispatchSteer":
        return await chat.dispatchSteer({ ...args, sessionId } as never);
      case "refreshIntegrations":
        return await chat.refreshIntegrations({ sessionId });
      case "cancelDispatchedSteer":
        return await chat.cancelDispatchedSteer({ ...args, sessionId } as never);
      case "stopTask":
        return await chat.stopTask({ sessionId, taskId: requiredArg(args, "taskId", name) });
      case "backgroundCommand":
        return await chat.backgroundCommand({ sessionId, itemId: requiredArg(args, "itemId", name) });
      case "restoreCancelledQueue":
        return await chat.restoreCancelledQueue({ ...args, sessionId } as never);
      case "recoverTurn":
        return await chat.recoverTurn({ ...args, sessionId } as never);
      case "resolveUnprocessedMessage":
        return await chat.resolveUnprocessedMessage({ ...args, sessionId } as never);
      case "dismissPendingInput":
        refuseUserOnlyConsentCard(chat, sessionId, args, caller);
        await chat.dismissPendingInput({ sessionId, itemId: requiredArg(args, "itemId", name) });
        return { ok: true };
      case "listEventWaits":
        return chat.listEventWaits({ sessionId, includeHistory: args.includeHistory === true });
      case "cancelEventWait":
        return chat.cancelEventWait({ sessionId, id: requiredArg(args, "id", name) });
      case "listScheduledWork":
        return await chat.listScheduledWork({ sessionId, includeTerminal: args.includeTerminal === true });
      case "setScheduledWorkItemPaused":
        return await chat.setScheduledWorkItemPaused({ sessionId, scheduleId: requiredArg(args, "scheduleId", name), paused: args.paused === true });
      case "runScheduledWorkNow":
        // The person's own client pressing Run now is the person; anything else is an agent.
        return await chat.runScheduledWorkNow({
          sessionId,
          scheduleId: requiredArg(args, "scheduleId", name),
          requestedBy: caller.userClient ? "person" : "agent",
        });
      case "cancelScheduledWork":
        return await chat.cancelScheduledWork({
          sessionId,
          scheduleId: requiredArg(args, "scheduleId", name),
          ifUnchanged: readScheduledWorkIdentity(args.ifUnchanged),
        });
      case "setScheduledWorkPaused":
        return await chat.setScheduledWorkPaused({ sessionId, paused: args.paused === true });
      case "createScheduledWork": {
        // A routine on the scout's own chat: exactly one of cron, runAt or delaySeconds.
        const prompt = requiredArg(args, "prompt", name);
        const cron = typeof args.cron === "string" && args.cron.trim() ? args.cron.trim() : null;
        const runAt = typeof args.runAt === "string" && args.runAt.trim() ? args.runAt.trim() : null;
        const delaySeconds = typeof args.delaySeconds === "number" && Number.isFinite(args.delaySeconds) ? args.delaySeconds : null;
        if (Number(cron != null) + Number(runAt != null) + Number(delaySeconds != null) !== 1) {
          throw new BotCallError("bots.chat.createScheduledWork needs exactly one of cron, runAt or delaySeconds.", "invalid_params", "params");
        }
        const base = {
          sessionId,
          prompt,
          ...(typeof args.reason === "string" && args.reason.trim() ? { reason: args.reason.trim() } : {}),
          ...(typeof args.timeZone === "string" && args.timeZone.trim() ? { timeZone: args.timeZone.trim() } : {}),
        };
        return await chat.createScheduledWork(
          cron
            ? { ...base, cron, ...(typeof args.recurring === "boolean" ? { recurring: args.recurring } : {}) }
            : runAt
              ? { ...base, runAt, recurring: false }
              : { ...base, delaySeconds: delaySeconds!, recurring: false },
        );
      }
      case "getFallbackChain":
        return chat.getFallbackChain({ sessionId } as never);
      case "setFallbackChain":
        // `chain: null` clears it; the chat service validates the steps.
        return chat.setFallbackChain({ ...args, sessionId } as never);
      case "resumeUsageLimitNow":
        return await chat.resumeUsageLimitNow({ sessionId });
      case "continueUsageLimitOnAlternate":
        return await chat.continueUsageLimitOnAlternate({ sessionId });
      case "recoverContinuity":
        return await chat.recoverContinuity({ ...args, sessionId } as never);
      case "reactToMessage": {
        const rawEmoji = args.emoji;
        const emoji = rawEmoji === null || rawEmoji === "" ? null : requiredArg(args, "emoji", name);
        return await chat.reactToMessage({
          sessionId,
          targetKey: requiredArg(args, "targetKey", name),
          emoji: emoji as never,
          ...(args.part !== undefined ? { part: args.part as never } : {}),
        });
      }
      case "getContextUsage":
        return await chat.getContextUsage?.({ sessionId }) ?? null;
      case "listChildren": {
        // The chats this scout started (the Activity tab), from its own runtime.
        const sessions = await chat.listSessions(undefined, { includeIdentity: false, includeAutomation: false, includeArchived: args.includeArchived === true } as never);
        return sessions.filter((session) => session.orchestrationParentSessionId === sessionId);
      }
      case "listOutputs": {
        // The Activity tab's PRs and proof (what the CTO's Library held): PRs on
        // the lanes of the chats it started, and the proof filed by its chat and
        // its newest children, all from its own runtime. Reads only.
        const sessions = await chat.listSessions(undefined, { includeIdentity: false, includeAutomation: false, includeArchived: false } as never);
        const children = sessions
          .filter((session) => session.orchestrationParentSessionId === sessionId)
          .sort((left, right) => (left.startedAt < right.startedAt ? 1 : left.startedAt > right.startedAt ? -1 : 0));
        const childLanes = new Set(children.map((child) => child.laneId).filter(Boolean));
        let prs: PrSummary[] = [];
        try {
          prs = (host.runtime.prService?.listAll() ?? []).filter((pr) => childLanes.has(pr.laneId));
        } catch (error) {
          deps.logger.warn("bots.outputs_prs_failed", { botId, error: errorText(error) });
        }
        const owners = [sessionId, ...children.slice(0, OUTPUT_PROOF_CHILD_CAP).map((child) => child.sessionId)];
        const seen = new Set<string>();
        const proof: ComputerUseArtifactView[] = [];
        for (const owner of owners) {
          let listed: ComputerUseArtifactView[] = [];
          try {
            listed = host.runtime.computerUseArtifactBrokerService.listArtifacts({
              owner: { kind: "chat_session", id: owner },
              ...PROOF_LISTING_ARTIFACT_FILTER,
              limit: OUTPUT_PROOF_PER_CHAT,
            });
          } catch (error) {
            deps.logger.warn("bots.outputs_proof_failed", { botId, error: errorText(error) });
          }
          for (const artifact of listed) {
            if (seen.has(artifact.id)) continue;
            seen.add(artifact.id);
            proof.push(artifact);
          }
        }
        proof.sort((left, right) => (left.createdAt < right.createdAt ? 1 : left.createdAt > right.createdAt ? -1 : 0));
        return { prs, proof };
      }
      case "listProof": {
        // The proof in its replies: what its chat holds, or one cited id (a chat it started may have filed it).
        const artifactId = typeof args.artifactId === "string" ? args.artifactId.trim() : "";
        return host.runtime.computerUseArtifactBrokerService.listArtifacts({
          ...(artifactId ? { artifactId, limit: 1 } : { owner: { kind: "chat_session", id: sessionId }, limit: 500 }),
          ...PROOF_LISTING_ARTIFACT_FILTER,
        });
      }
      case "readProof": {
        // One proof file by id, whole or (with an offset) one slice. Only ids: the caller never picks a path.
        const artifactId = requiredArg(args, "artifactId", name);
        const broker = host.runtime.computerUseArtifactBrokerService;
        const uri = broker.listArtifacts({ artifactId, limit: 1 })[0]?.uri;
        if (!uri) throw new BotCallError("That proof isn't here.", "refused");
        const reads = createSyncArtifactReads({
          projectRoot: host.runtime.projectRoot,
          artifactsDir: resolveAdeLayout(host.runtime.projectRoot).artifactsDir,
          findArtifactUri: () => uri,
        });
        return typeof args.offset === "number"
          ? await reads.readArtifactRange({ artifactId, offset: args.offset, ...(typeof args.length === "number" ? { length: args.length } : {}) })
          : await reads.readArtifact({ artifactId });
      }
      case "saveTempAttachment": {
        // A fresh name in the runtime's own attachment store; the caller never picks the path.
        const dir = projectAttachmentsDir(host.runtime.projectRoot);
        return declaresImage(args) ? await saveImageTempAttachment(dir, args) : await saveFileTempAttachment(dir, args);
      }
      case "getImageDataUrl": {
        // The scout's attachments, its artifacts and its own workspace; nothing else on the machine.
        return await readScopedImageDataUrl({
          baseDir: host.runtime.workspaceRoot,
          inputPath: requiredArg(args, "path", name),
          allowedRoots: [
            projectAttachmentsDir(host.runtime.projectRoot),
            resolveAdeLayout(host.runtime.projectRoot).artifactsDir,
            host.runtime.workspaceRoot,
          ],
          onOutsideRoot: () => new BotCallError(`That picture isn't in this ${BRAND.BOT_NOUN}'s attachments or workspace.`, "refused", "policy"),
          onMissing: () => new BotCallError("That picture is no longer on this computer.", "not_found"),
          options: { logger: host.runtime.logger },
        });
      }
      case "archive":
        await chat.archiveSession({ sessionId });
        return { ok: true };
      case "unarchive":
        await chat.unarchiveSession({ sessionId });
        return { ok: true };
      case "delete":
        return await chat.deleteSession({ sessionId });
      default:
        throw new BotCallError(`bots.chat.${name} isn't a call a ${BRAND.BOT_NOUN}'s chat takes.`, "unknown_method", "params");
    }
  };

  const START_HISTORY_DEDUPE_MAX_EVENTS = 128;

  /**
   * True when the chat's recent stored history already has a `user_message`
   * with this exact `clientSendId`, so a retry after a brain restart (when
   * `sendMessage`'s in-memory cache was lost) does not send the same message twice.
   */
  const hasStoredClientSendId = async (
    botId: BotId,
    host: LocalHost,
    sessionId: string,
    clientSendId: string,
  ): Promise<boolean> => {
    const trimmed = clientSendId.trim();
    if (!trimmed || typeof host.chat.getChatEventHistory !== "function") return false;
    const history = await host.chat.getChatEventHistory(sessionId, { maxEvents: START_HISTORY_DEDUPE_MAX_EVENTS }).catch((error) => {
      deps.logger.warn("bots.start_history_read_failed", { botId, error: errorText(error) });
      return null;
    });
    return Boolean(history?.events?.some(({ event }) =>
      event.type === "user_message"
      && typeof event.clientSendId === "string"
      && event.clientSendId.trim() === trimmed,
    ));
  };

  /** A new scout's first message on its home: its chat is made, and the message lands once. */
  const startScoutHere = async (
    botId: BotId,
    host: LocalHost,
    text: string,
    clientSendId?: string | null,
  ): Promise<{ started: boolean; sessionId: string }> => {
    const sessionId = await scoutSessionId(botId, host, { create: true }) as string;
    if (clientSendId) {
      if (await hasStoredClientSendId(botId, host, sessionId, clientSendId)) {
        return { started: true, sessionId };
      }
    } else {
      // An unreadable transcript still sends: `clientSendId` keeps a resend from landing twice.
      const transcript = await host.chat.readTranscript(sessionId, 5).catch((error) => {
        deps.logger.warn("bots.start_transcript_read_failed", { botId, error: errorText(error) });
        return [];
      });
      if (transcript.some((entry) => entry.role === "user")) return { started: false, sessionId };
    }
    // The person's own words (a scout the person made): no `sentBy`, so the
    // chat shows and treats it as the person's message.
    // A full queue drops it: the caller hears that, and keeps the words.
    assertSendTaken(await host.chat.sendMessage(
      { sessionId, text: text.slice(0, BOT_ASK_MAX_TEXT_CHARS), clientSendId: clientSendId ?? `botstart:${botId}` } as never,
      { ...(clientSendId ? { routeActiveToSteer: true } : {}), awaitDispatch: false } as never,
    ));
    return { started: true, sessionId };
  };

  /**
   * A message an agent sends or steers into a scout's chat (not the person's
   * own client) says so: with no `sentBy` it would read as the person's own
   * words. A `sentBy` the caller already set (it only lowers trust) stays.
   */
  const fromCaller = ({ sentByUser, ...args }: Record<string, unknown>, caller: LocalCaller): Record<string, unknown> => {
    if (caller.userClient) return { ...args, ...(sentByUser === true ? { sentByUser } : {}) };
    const metadata = isRecord(args.metadata) ? args.metadata : {};
    if (isRecord(metadata.sentBy)) return args;
    return { ...args, metadata: { ...metadata, sentBy: { kind: "cto" } } };
  };

  /**
   * A new scout's job from an agent (the `createBot` tool, through the port),
   * never the person's words: a scout-made scout gets its maker's ask; any
   * other scout gets an ask from the chat that sent it.
   */
  const agentStartAsk = (botId: BotId, text: string): BotAskArgs => {
    const maker = registry.get(botId)?.createdBy;
    const machineKey = deps.localMachineKey() ?? "";
    return {
      botId,
      text: text.slice(0, BOT_ASK_MAX_TEXT_CHARS),
      requestId: botStartRequestId(botId),
      hops: 1,
      from: maker?.kind === "bot"
        ? { kind: "bot", botId: maker.botId, sessionId: null, machineKey, title: registry.get(maker.botId)?.name ?? BRAND.BOT_NOUN }
        : { kind: "chat", sessionId: null, machineKey, title: BRAND.NAME },
      replyTo: null,
    };
  };

  /**
   * Read-only transcript export from a former home: serves `chat.getEventHistory`
   * / `chat.getEventHistoryPage` for a scout that moved away, ONLY if this
   * computer already holds that scout's local chat (a local checkout for a
   * project CTO, or a bots-scope memory folder on disk). Never boots for a
   * scout this computer never held.
   */
  const readFormerHomeHistory = async (
    botId: BotId,
    bot: BotSummary,
    method: "chat.getEventHistory" | "chat.getEventHistoryPage",
    args: Record<string, unknown>,
  ): Promise<unknown | null> => {
    try {
      let chat: AgentChatService | null = null;
      let lookupBotId: BotId | null = botId;
      if (bot.kind === "cto") {
        const project = localProjectOf(botId, bot);
        if (project) {
          const { runtime } = await deps.scopes.get(project.projectId);
          chat = runtime.agentChatService ?? null;
          lookupBotId = null;
        }
      }
      if (!chat) {
        const stateRoot = resolveBotsStateRoot(resolveMachineAdeLayout());
        if (!fs.existsSync(botMemoryRoot(stateRoot, botId))) return null;
        const scope = deps.botsScope();
        const runtime = scope ? (await scope.bootedRuntime() ?? (await scope.runtimeForDelivery?.().catch(() => null) ?? null)) : null;
        chat = runtime?.agentChatService ?? null;
        lookupBotId = botId;
      }
      if (!chat) return null;
      const requestedId = typeof args.sessionId === "string" && args.sessionId.trim() ? args.sessionId.trim() : null;
      const sessions = await chat.listBotSessions(lookupBotId);
      const sessionId = requestedId
        ? (sessions.some((row) => row.sessionId === requestedId) ? requestedId : null)
        : (sessions[0]?.sessionId ?? null);
      if (!sessionId) return null;
      if (method === "chat.getEventHistory") {
        return await chat.getChatEventHistory(sessionId, {
          ...(args.includeLeadingMessage === true ? { includeLeadingMessage: true } : {}),
          ...(typeof args.maxEvents === "number" ? { maxEvents: args.maxEvents } : {}),
          ...(typeof args.maxBytes === "number" ? { maxBytes: args.maxBytes } : {}),
        });
      }
      return await chat.getChatEventHistoryPage(sessionId, {
        beforeOffset: Number(args.beforeOffset),
        ...(typeof args.beforeSequence === "number" ? { beforeSequence: args.beforeSequence } : {}),
        ...(typeof args.maxBytes === "number" ? { maxBytes: args.maxBytes } : {}),
      } as Parameters<AgentChatService["getChatEventHistoryPage"]>[1]);
    } catch (error) {
      logger.warn("bots.former_home_history_read_failed", { botId, error: errorText(error) });
      return null;
    }
  };

  /** Pulls and imports a moved scout's conversation onto this home's chat service. */
  const importConversation = async (args: {
    botId: BotId;
    chatBotId: BotId | null;
    copy: CtoAccountCopy;
    fromHome?: CtoAdoptFromHomeHint | null;
    laneId?: string | null;
    importIntoChat: BotTranscriptImportSink;
  }): Promise<CtoConversationImportResult> => {
    const bot = registry.get(args.botId);
    const localDeviceId = deps.localDeviceId();
    // Never pass this home's own brand-new session id as the former home's
    // session id: once the new home hosts the scout, `bot.status.sessionId`
    // switches to the new home's chat before adoption finishes.
    const statusSessionId = bot?.status?.sessionId
      && (!localDeviceId || bot.status.homeDeviceId !== localDeviceId)
      ? bot.status.sessionId
      : null;
    return await transferMovedBotTranscript(
      {
        cloudApi: deps.cloudApi,
        machineBridge: deps.machineBridge,
        localDeviceId: deps.localDeviceId,
        localMachineKey: deps.localMachineKey,
        logger,
      },
      {
        botId: args.botId,
        chatBotId: args.chatBotId,
        copy: args.copy,
        fromHome: args.fromHome,
        statusSessionId,
        modelId: bot?.brain?.modelId ?? null,
        laneId: args.laneId ?? null,
        importIntoChat: args.importIntoChat,
      },
    );
  };

  /**
   * `bots.call` on this brain: one method on a scout hosted HERE, after the
   * policy check. `ask` answers a `BotAskResult`, never throws a refusal.
   */
  const call = async (raw: unknown, caller: BotsCallCaller): Promise<unknown> => {
    const req = withOwnId(readBotsCallParams(raw));
    const refusal = botsCallRefusal(req.method, caller);
    if (refusal) throw new BotCallError(refusal.message, refusal.kind === "role" ? "role_required" : "policy_refused", refusal.kind);
    if (req.method === "chat.heldStart") {
      // The person's first message this brain keeps for a new DAEX Cloud
      // scout until its chat takes it (`queuePersonStart`): read from this
      // brain's own file, so a page opened again shows it. Wakes nothing.
      // `refused`: those that will not be sent, each with why, until the person drops it (`chat.cancelStart` with its id).
      const refused = deferred.refused(req.botId).map((entry) => ({ ...heldStart(entry), id: entry.clientSendId || entry.ask.requestId, reason: entry.refused }));
      return { held: heldStarts(req.botId), ...(refused.length ? { refused } : {}) };
    }
    if (req.method === "chat.cancelStart") {
      const clientSendId = isRecord(req.args) && typeof req.args.clientSendId === "string" && req.args.clientSendId.trim()
        ? req.args.clientSendId.trim().slice(0, 200)
        : null;
      const wasRefused = clientSendId !== null && deferred.refused(req.botId).some((entry) => clientSendId === (entry.clientSendId || entry.ask.requestId));
      const removal = deferred.removePersonStarts(req.botId, clientSendId);
      if (!removal.ok) {
        throw new BotCallError(`Couldn't clear queued messages for this ${BRAND.BOT_NOUN} on this computer.`, "cancel_failed");
      }
      // A refused message waited for no launch, so dropping it ends none.
      if (removal.left === 0 && !wasRefused) {
        launchCancelGeneration.set(req.botId, (launchCancelGeneration.get(req.botId) ?? 0) + 1);
        launchesAsked.delete(req.botId);
        launchesInFlight.delete(req.botId);
        launchStatusCheckedAt.delete(req.botId);
      }
      if (deferred.read().length === 0) stopDeferredFastSync();
      return { cancelled: true, removed: removal.removed, left: removal.left };
    }
    let resolution = resolve(req.botId);
    // A move can reach the caller before its destination. Refresh once,
    // then still enforce the hosted-here boundary on inbound calls.
    if (resolution.kind !== "local" && resolution.kind !== "deleted") {
      await registry.synced?.().catch(() => false);
      resolution = resolve(req.botId);
    }
    if (resolution.kind === "cloud" && req.method === "chat.startScout") {
      // A new DAEX Cloud scout has no computer to send to yet: this brain
      // queues the message (and starts the computer) on the person's behalf.
      const text = isRecord(req.args) && typeof req.args.text === "string" ? req.args.text.trim() : "";
      const clientSendId = isRecord(req.args) && typeof req.args.clientSendId === "string" && req.args.clientSendId.trim()
        ? req.args.clientSendId.trim().slice(0, 64)
        : null;
      const requestedLaunchId = isRecord(req.args) && typeof req.args.launchId === "string" && req.args.launchId.trim()
        ? req.args.launchId.trim().slice(0, 64)
        : null;
      if (!text) throw new BotCallError(`A new ${BRAND.BOT_NOUN}'s first message can't be empty.`, "invalid_params", "params");
      const started = await queuePersonStart(req.botId, text, clientSendId, requestedLaunchId);
      return { started: true, sessionId: null, delivery: started.delivery, ...(started.launchId ? { launchId: started.launchId } : {}) };
    }
    // A scout that moved to another home keeps its old transcript readable on
    // its former home so the new home can pull the full conversation cleanly.
    if (
      (resolution.kind === "machine" || resolution.kind === "cloud")
      && (req.method === "chat.getEventHistory" || req.method === "chat.getEventHistoryPage")
    ) {
      const former = await readFormerHomeHistory(req.botId, resolution.bot, req.method, isRecord(req.args) ? req.args : {});
      if (former) return former;
    }
    if (resolution.kind !== "local") {
      const message = resolution.kind === "deleted"
        ? `That ${BRAND.BOT_NOUN} was deleted.`
        : resolution.kind === "unknown"
          ? `No ${BRAND.BOT_NOUN} ${req.botId} is on this account.`
          : resolution.kind === "no_home"
            ? `${resolution.bot.name} has no home computer yet.`
            : `${resolution.bot.name} lives on ${describeHome(resolution)}, not on this computer. Send the call there.`;
      if (req.method === "ask") {
        return {
          accepted: false,
          code: resolution.kind === "deleted" ? "deleted" : "unknown_bot",
          message,
        } satisfies BotAskResult;
      }
      throw new BotCallError(message, resolution.kind === "deleted" ? "bot_deleted" : "bot_not_hosted_here");
    }
    const host = await localHost(req.botId, resolution);
    return await runLocal(req.botId, host, req.method, req.args, { userClient: caller.userClient, thisDesktop: caller.thisDesktop });
  };

  /* ── The way out (`BotHostPort`) ── */

  const findAccountMachine = async (home: BotHome): Promise<AccountMachineLike | null> => {
    const bridge = await deps.machineBridge().catch(() => null);
    if (!bridge) return null;
    let machines: AccountMachineLike[];
    try {
      machines = await bridge.listAccountMachines();
    } catch (error) {
      logger.warn("bots.machine_list_failed", { error: errorText(error) });
      return null;
    }
    if (home.kind === "cloud" && home.machineKey) {
      const byKey = machines.find((machine) => machine.machineKey === home.machineKey);
      if (byKey) return byKey;
    }
    return home.deviceId ? machines.find((machine) => machine.deviceId === home.deviceId) ?? null : null;
  };

  /** `bots.call` on another machine's brain, over the agents' paired connection. */
  const callOnMachine = async (machineKey: string, req: BotsCallRequest, wake: boolean): Promise<unknown> => {
    const bridge = await deps.machineBridge().catch(() => null);
    if (!bridge) throw new Error(`This computer can't reach your other computers right now.`);
    const answer = await bridge.call({
      machine: machineKey,
      scope: { kind: "machine" },
      method: "bots.call",
      params: { botId: req.botId, method: req.method, ...(req.args !== undefined ? { args: req.args } : {}) },
      caller: { chatSessionId: null },
      wake,
    });
    return answer.result;
  };

  const portCall = async (request: BotsCallRequest, refreshed = false): Promise<unknown> => {
    const req = withOwnId(request);
    const resolution = resolve(req.botId);
    const send = async (machineKey: string, wake: boolean) => {
      try {
        return await callOnMachine(machineKey, req, wake);
      } catch (error) {
        // Only a typed refusal before dispatch permits a retry. A transport
        // failure may have happened after the remote operation completed.
        // machineBridge.request adds the peer name and retains the RPC error as cause.
        const refusal = error instanceof Error && isRecord(error.cause) ? error.cause : error;
        if (refreshed || !isRecord(refusal) || refusal.code !== "bot_not_hosted_here") throw error;
        await registry.synced().catch(() => false);
        const next = resolve(req.botId);
        if ((next.kind === "machine" || next.kind === "cloud")
          && (await findAccountMachine(next.home))?.machineKey === machineKey) throw error;
        return portCall(req, true);
      }
    };
    switch (resolution.kind) {
      case "local": {
        // The scout tools run at cto role in a chat: an agent, not the person.
        const refusal = botsCallRefusal(req.method, { role: "cto", userClient: false, remoteBrain: false });
        if (refusal) throw new BotCallError(refusal.message, "policy_refused", refusal.kind);
        return await runLocal(req.botId, await localHost(req.botId, resolution), req.method, req.args, AGENT_CALLER);
      }
      case "machine": {
        const machine = await findAccountMachine(resolution.home);
        if (!machine || !machine.online) {
          throw new BotCallError(`${resolution.home.name} is offline, so ${resolution.bot.name} can't answer. Nothing was sent; try again when it is on.`, "home_offline");
        }
        return await send(machine.machineKey, false);
      }
      case "cloud": {
        const machine = await findAccountMachine(resolution.home);
        if (!machine) throw new BotCallError(`${resolution.bot.name}'s ${BRAND.CLOUD_NAME} computer isn't ready yet. Ask it something to start it.`, "home_starting");
        // A read never starts a resting computer (its copy answers instead); work does.
        return await send(machine.machineKey, !isReadMethod(req.method));
      }
      case "deleted":
        throw new BotCallError(`That ${BRAND.BOT_NOUN} was deleted.`, "bot_deleted");
      case "no_home":
        throw new BotCallError(`${resolution.bot.name} has no home computer yet.`, "no_home");
      default:
        throw new BotCallError(`No ${BRAND.BOT_NOUN} ${req.botId} is on this account.`, "unknown_bot");
    }
  };

  /** Before an ask leaves: this machine records who waits for its answer, under the ask's own token. */
  const recordWaitingParent = async (ask: BotAskArgs, homeMachineKey: string, homeName: string): Promise<void> => {
    const replyTo = ask.replyTo;
    if (!replyTo) return;
    const mine = deps.localMachineKey();
    if (!mine || replyTo.machineKey !== mine) return;
    const chats = deps.crossScopeChats();
    if (!chats) return;
    const located = await chats.locateChat(replyTo.sessionId, { boot: false }).catch(() => null);
    chats.recordRemoteChild({
      parentChatSessionId: replyTo.sessionId,
      parentScope: located?.scope ?? null,
      childSessionId: botAskChildSessionId(ask.botId, ask.requestId),
      machineKey: homeMachineKey,
      machineName: homeName,
      wakeToken: replyTo.wakeToken,
    });
  };

  const refusal = (code: Extract<BotAskResult, { accepted: false }>["code"], message: string): BotAskResult =>
    ({ accepted: false, code, message });

  /**
   * An ask's answer, and whether it now waits in the deferred queue rather
   * than in a chat or the account's queue. `retry`: the queue's own entry,
   * tried again (`deferred.flush`); it is in the queue already.
   */
  type Delivery = { result: BotAskResult; kept: boolean };
  const done = (result: BotAskResult): Delivery => ({ result, kept: false });

  const deliver = async (asked: BotAskArgs, retry: DeferredAsk | null): Promise<Delivery> => {
    if (!isBotId(asked?.botId)) return done(refusal("unknown_bot", `That isn't a ${BRAND.BOT_NOUN}'s id.`));
    const input = withOwnId(asked);
    if (input.from?.botId && registry.canonicalId(input.from.botId) === input.botId) {
      return done(refusal("self", `A ${BRAND.BOT_NOUN} can't ask itself. Answer it in this turn instead.`));
    }
    const resolution = resolve(input.botId);
    switch (resolution.kind) {
      case "deleted":
        return done(refusal("deleted", `That ${BRAND.BOT_NOUN} was deleted.`));
      case "unknown":
        return done(refusal("unknown_bot", `No ${BRAND.BOT_NOUN} ${input.botId} is on this account.`));
      case "no_home":
        return done(refusal("home_offline", `${resolution.bot.name} has no home computer yet, so it can't take an ask.`));
      case "local": {
        await recordWaitingParent(input, deps.localMachineKey() ?? "", BRAND.NAME).catch((error: unknown) => {
          logger.warn("bots.ask_record_failed", { botId: input.botId, error: errorText(error) });
        });
        // Kept with this computer's files: the scout gets it where it lives after the move.
        if (deps.moveRefusal?.()) return keptForLater(retry ?? { ask: input, at: now() }, retry !== null);
        const host = await localHost(input.botId, resolution);
        return done(await host.chat.acceptBotAsk(input));
      }
      case "machine": {
        const machine = await findAccountMachine(resolution.home);
        const name = machineLabel(machine, resolution.home.name);
        if (!machine || !machine.online) {
          return done(refusal("home_offline", `${name} is off, so ${resolution.bot.name} can't take your ask. Nothing was sent; ask again when ${name} is on.`));
        }
        try {
          await recordWaitingParent(input, machine.machineKey, name);
          const answer = await callOnMachine(machine.machineKey, { botId: input.botId, method: "ask", args: input }, false);
          return done(readAskResult(answer, input.requestId));
        } catch (error) {
          // A machine the account showed online that does not answer is off for this ask.
          logger.warn("bots.ask_machine_failed", { botId: input.botId, error: errorText(error) });
          return done(refusal("home_offline", `${name} didn't answer, so ${resolution.bot.name} didn't get your ask (${errorText(error)}). Ask again in a moment.`));
        }
      }
      case "cloud":
        return await askCloud(input, resolution, retry);
      default:
        return done(refusal("unknown_bot", `No ${BRAND.BOT_NOUN} ${input.botId} is on this account.`));
    }
  };

  const ask = async (input: BotAskArgs): Promise<BotAskResult> => (await deliver(input, null)).result;

  const readAskResult = (answer: unknown, requestId: string): BotAskResult => {
    if (isRecord(answer) && answer.accepted === true) {
      return { accepted: true, requestId: typeof answer.requestId === "string" ? answer.requestId : requestId, delivery: answer.delivery === "queued_cloud" ? "queued_cloud" : "live" };
    }
    if (isRecord(answer) && answer.accepted === false && typeof answer.code === "string") {
      return answer as BotAskResult;
    }
    return { accepted: true, requestId, delivery: "live" };
  };

  /**
   * A cloud home: live over `machines.call` when its computer is up; else the
   * account's queue keeps the ask and wakes the computer. A computer the idle
   * cleanup deleted is launched again (`kind: "bot"`), and the ask waits here
   * until the new computer wrote its home and its chat. Never `home_offline`.
   */
  const askCloud = async (input: BotAskArgs, resolution: Extract<BotResolution, { kind: "cloud" }>, retry: DeferredAsk | null): Promise<Delivery> => {
    const machine = await findAccountMachine(resolution.home);
    const name = resolution.home.name?.trim() || BRAND.CLOUD_NAME;
    if (machine?.online) {
      try {
        await recordWaitingParent(input, machine.machineKey, name);
        const answer = await callOnMachine(machine.machineKey, { botId: input.botId, method: "ask", args: input }, false);
        return done(readAskResult(answer, input.requestId));
      } catch (error) {
        // Asleep after all, or gone between the list and the call: the queue takes it.
        logger.info("bots.ask_cloud_live_failed", { botId: input.botId, error: errorText(error) });
      }
    }
    return await queueCloudAsk(input, resolution.bot, resolution.home, retry);
  };

  /** The scout's chat id on its current cloud home, or null when `bots.status` was written by another computer. */
  const cloudStatusSessionId = (bot: BotSummary, home: Extract<BotHome, { kind: "cloud" }>): string | null => {
    const sessionId = bot.status?.sessionId ?? null;
    if (!sessionId) return null;
    if (home.deviceId && bot.status?.homeDeviceId !== home.deviceId) return null;
    return sessionId;
  };

  /** Resets a gone cloud computer's home to a pending cloud home so deferred sends stop looping on the dead address. */
  const clearGoneCloudHome = async (botId: BotId, goneHome: Extract<BotHome, { kind: "cloud" }>): Promise<void> => {
    launchesAsked.delete(botId);
    launchStatusCheckedAt.delete(botId);
    const current = registry.get(botId)?.home ?? null;
    if (!current || current.kind !== "cloud") return;
    if (current.instanceId == null && current.machineKey == null) return;
    const sameComputer = (goneHome.machineKey != null && current.machineKey === goneHome.machineKey)
      || (goneHome.instanceId != null && current.instanceId === goneHome.instanceId);
    if (!sameComputer) return;
    try {
      await registry.write([{
        part: "home",
        botId,
        value: {
          kind: "cloud",
          instanceId: null,
          deviceId: null,
          machineKey: null,
          name: current.name ?? goneHome.name ?? BRAND.CLOUD_NAME,
          ...cloudSizeFieldsOf(current),
          chosenAt: new Date(now()).toISOString(),
        },
      }]);
    } catch (error) {
      logger.warn("bots.cloud_home_clear_failed", { botId, error: errorText(error) });
    }
  };

  const queueCloudAsk = async (
    input: BotAskArgs,
    bot: BotSummary,
    home: Extract<BotHome, { kind: "cloud" }>,
    retry: DeferredAsk | null,
  ): Promise<Delivery> => {
    const sessionId = cloudStatusSessionId(bot, home);
    const machineKey = home.machineKey;
    if (!machineKey || !sessionId) return await relaunchAndDefer(retry ?? input, bot, retry !== null);
    const api = await deps.cloudApi();
    if (!api) {
      // A kept ask waits through a sign-out; a new one is refused.
      if (retry) return keptForLater(retry, true);
      return done(refusal("home_offline", `Sign in to ${BRAND.NAME} to reach ${bot.name} on ${BRAND.CLOUD_NAME}.`));
    }
    try {
      await recordWaitingParent(input, machineKey, home.name?.trim() || BRAND.CLOUD_NAME);
      await api.sendChatMessage(machineKey, sessionId, {
        messageId: queueMessageId(input),
        text: input.text.slice(0, BOT_ASK_MAX_TEXT_CHARS),
        origin: "bot",
        botAsk: { botId: input.botId, requestId: input.requestId, hops: input.hops, from: input.from, replyTo: input.replyTo },
      });
      return done({ accepted: true, requestId: input.requestId, delivery: "queued_cloud" });
    } catch (error) {
      const code = isRecord(error) && typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "";
      if (code === CLOUD_BOT_COMPUTER_GONE_CODE) {
        await clearGoneCloudHome(bot.id, home);
        return await relaunchAndDefer(retry ?? input, bot, retry !== null);
      }
      // A kept ask was already accepted: the queue's limit only makes it wait.
      if (code === "rate_limited") return retry ? keptForLater(retry, true) : done(refusal("rate_limited", errorText(error)));
      if (code === "bot_ask_too_deep") return done(refusal("hops", errorText(error)));
      // Nothing can wake its computer (it lost its sign-in, or isn't available), so a new ask doesn't wait for it unseen.
      if (code === "computer_unavailable" && !retry) return done(refusal("home_offline", errorText(error)));
      logger.warn("bots.ask_queue_failed", { botId: input.botId, code, error: errorText(error) });
      // Kept here and sent again when the scout's home or status changes.
      return keptForLater(retry ?? { ask: input, at: now() }, retry !== null);
    }
  };

  /* ── Asks waiting for a new cloud computer (`botDeferredQueue.ts`) ── */

  /**
   * While at least one message or ask is waiting on a booting DAEX Cloud
   * computer, sync the account registry on a short bounded cadence (2s, up to
   * 3 min for asks, or up to 15 min while a person's start is held and its
   * launch is still alive) instead of waiting up to 30s for background sync.
   * After that a message or ask whose scout has its chat is tried once a
   * minute: nothing else may happen there (its computer moved, or its server
   * was busy for a moment), and newer messages wait behind a person's.
   */
  const DEFERRED_FAST_SYNC_MS = 2_000;
  const DEFERRED_FAST_SYNC_MAX_MS = 3 * 60_000;
  const DEFERRED_START_FAST_SYNC_MAX_MS = 15 * 60_000;
  const DEFERRED_SLOW_RETRY_MS = 60_000;
  const LAUNCH_STATUS_CHECK_INTERVAL_MS = 15_000;
  const DONE_LAUNCH_LIVE_MS = 5 * 60_000;
  const AD_PROOF_ID_PATTERN = /^[A-Za-z0-9:_-]{1,64}$/;
  const PERSON_START_TRANSIENT_STATUSES = new Set([408, 425, 429]);
  let deferredSyncTimer: ReturnType<typeof setTimeout> | null = null;
  let deferredSyncRunning = false;
  let deferredSyncStartedAt = 0;
  /** The timer that is set is the slow one: a new keep starts a fast window in its place. */
  let deferredSyncSlow = false;
  const launchStatusCheckedAt = new Map<BotId, number>();

  const stopDeferredFastSync = (): void => {
    if (deferredSyncTimer) {
      clearTimeout(deferredSyncTimer);
      deferredSyncTimer = null;
    }
    deferredSyncStartedAt = 0;
    deferredSyncSlow = false;
  };

  /** True when at least one held person start still has a non-terminal cloud launch. */
  const hasLiveStartLaunch = async (entries: readonly DeferredAsk[]): Promise<boolean> => {
    const startBots = [...new Set(entries.filter((entry) => entry.personStart).map((entry) => entry.ask.botId))];
    if (!startBots.length) return false;
    const api = await deps.cloudApi().catch((error: unknown) => {
      logger.warn("bots.launch_status_api_failed", { error: errorText(error) });
      return null;
    });
    let anyLive = false;
    for (const botId of startBots) {
      const asked = launchesAsked.get(botId);
      if (!asked) {
        if (launchesInFlight.has(botId)) {
          anyLive = true;
          continue;
        }
        if (api && typeof api.activeBotLaunches !== "function") continue;
        // Not known now (no sign-in for a moment, a read that failed): asked again at the next pass.
        if (!api) {
          anyLive = true;
          continue;
        }
        const checkedAt = launchStatusCheckedAt.get(botId) ?? 0;
        if (now() - checkedAt < LAUNCH_STATUS_CHECK_INTERVAL_MS) continue;
        launchStatusCheckedAt.set(botId, now());
        const listed = await api.activeBotLaunches(botId).catch((error: unknown) => {
          logger.warn("bots.active_launches_read_failed", { botId, error: errorText(error) });
          return null;
        });
        if (!listed) {
          launchStatusCheckedAt.delete(botId);
          anyLive = true;
          continue;
        }
        const active = listed.launches?.find((launch) =>
          launch.kind === "bot"
          && launch.bot?.botId === botId
          && launch.state !== "failed"
          && launch.state !== "cancelled"
          && (launch.state !== "done" || now() - (launch.updatedAt || launch.createdAt || 0) <= DONE_LAUNCH_LIVE_MS),
        ) ?? null;
        if (active) {
          launchesAsked.set(botId, { at: active.createdAt || now(), launchId: active.launchId });
          anyLive = true;
        }
        continue;
      }
      if (!api || typeof api.launchStatus !== "function") {
        anyLive = true;
        continue;
      }
      const checkedAt = launchStatusCheckedAt.get(botId) ?? 0;
      if (now() - checkedAt < LAUNCH_STATUS_CHECK_INTERVAL_MS) {
        anyLive = true;
        continue;
      }
      launchStatusCheckedAt.set(botId, now());
      const record = await api.launchStatus(asked.launchId).catch((error: unknown) => {
        logger.warn("bots.launch_status_read_failed", { botId, launchId: asked.launchId, error: errorText(error) });
        return null;
      });
      if (
        record
        && (
          record.state === "failed"
          || record.state === "cancelled"
          || (record.state === "done" && now() - (record.updatedAt || asked.at) > DONE_LAUNCH_LIVE_MS)
        )
      ) {
        if (launchesAsked.get(botId)?.launchId === asked.launchId) launchesAsked.delete(botId);
        continue;
      }
      anyLive = true;
    }
    return anyLive;
  };

  /** A home with a chat to send to: a cloud one whose computer and chat are known, or this computer. */
  const canTakeStart = (botId: BotId): boolean => {
    const resolution = resolve(botId);
    return resolution.kind === "local"
      || (resolution.kind === "cloud" && Boolean(resolution.home.machineKey && cloudStatusSessionId(resolution.bot, resolution.home)));
  };

  /** How long until the kept entries are tried again; null: only a registry change or a new send does. */
  const nextDeferredSyncIn = async (entries: readonly DeferredAsk[]): Promise<number | null> => {
    if (disposed || entries.length === 0) return null;
    const elapsed = now() - deferredSyncStartedAt;
    if (elapsed <= DEFERRED_FAST_SYNC_MAX_MS
      || (elapsed <= DEFERRED_START_FAST_SYNC_MAX_MS && await hasLiveStartLaunch(entries))) return DEFERRED_FAST_SYNC_MS;
    return entries.some((entry) => entry.personStart || canTakeStart(entry.ask.botId)) ? DEFERRED_SLOW_RETRY_MS : null;
  };

  const ensureDeferredFastSync = (refreshWindow = false): void => {
    if (disposed || deferred.read().length === 0) return;
    if (deferredSyncSlow && !deferredSyncRunning) stopDeferredFastSync();
    if (refreshWindow || !deferredSyncStartedAt) deferredSyncStartedAt = now();
    if (deferredSyncTimer || deferredSyncRunning) return;
    const tick = async () => {
      deferredSyncTimer = null;
      const kept = deferred.read();
      if (await nextDeferredSyncIn(kept) === null) {
        stopDeferredFastSync();
        return;
      }
      deferredSyncRunning = true;
      try {
        // While no scout can take its message yet, a slow look only ends those that waited a day.
        if (!deferredSyncSlow || kept.some((entry) => canTakeStart(entry.ask.botId))) {
          if (typeof registry.synced === "function") await registry.synced().catch(() => false);
          await deferred.flush().catch(() => undefined);
        }
      } finally {
        deferredSyncRunning = false;
      }
      const wait = await nextDeferredSyncIn(deferred.read());
      if (deferredSyncTimer) return;
      if (wait === null) {
        stopDeferredFastSync();
        return;
      }
      deferredSyncSlow = wait === DEFERRED_SLOW_RETRY_MS;
      deferredSyncTimer = setTimeout(() => void tick(), wait);
      deferredSyncTimer.unref?.();
    };
    deferredSyncTimer = setTimeout(() => void tick(), DEFERRED_FAST_SYNC_MS);
    deferredSyncTimer.unref?.();
  };

  /**
   * Keeps an ask here for later. Accepted only once it is on disk: an ask
   * that can't be kept is refused, so the asker can ask again. `inQueue`: the
   * queue's own entry, tried again; it stays where it is.
   */
  const keptForLater = (entry: DeferredAsk, inQueue: boolean): Delivery => {
    if (!inQueue && !deferred.keep(entry)) {
      return done(refusal("home_offline", `${BRAND.NAME} couldn't keep the ask on this computer, so nothing was sent. Ask again in a moment.`));
    }
    ensureDeferredFastSync(entry.personStart === true && !inQueue);
    return { result: { accepted: true, requestId: entry.ask.requestId, delivery: "queued_cloud" }, kept: true };
  };

  const launchesAsked = new Map<BotId, { at: number; launchId: string }>();
  const launchesInFlight = new Map<BotId, Promise<string | null>>();
  const launchCancelGeneration = new Map<BotId, number>();
  const relaunchAndDefer = async (
    kept: BotAskArgs | DeferredAsk,
    bot: BotSummary,
    inQueue: boolean,
    options?: { surfaceLaunchError?: boolean; launchId?: string | null; adProofMessageId?: string | null },
  ): Promise<Delivery & { launchId?: string | null }> => {
    const entry: DeferredAsk = "ask" in kept && "at" in kept ? kept as DeferredAsk : { ask: kept as BotAskArgs, at: now() };
    const alreadyHeld = inQueue || deferred.read().some((existing) =>
      existing.ask.botId === entry.ask.botId && existing.ask.requestId === entry.ask.requestId,
    );
    const stored = keptForLater(entry, inQueue);
    if (!stored.result.accepted) return stored;
    const startGen = launchCancelGeneration.get(bot.id) ?? 0;
    const last = launchesAsked.get(bot.id) ?? null;
    const proposedNewId = Boolean(options?.launchId && last && options.launchId !== last.launchId);
    let activeLaunchId: string | null = !proposedNewId && last && now() - last.at <= 5 * 60_000 ? last.launchId : null;
    if (activeLaunchId) {
      const api = await deps.cloudApi().catch((error: unknown) => {
        logger.warn("bots.launch_status_api_failed", { botId: bot.id, error: errorText(error) });
        return null;
      });
      if (api && typeof api.launchStatus === "function") {
        const record = await api.launchStatus(activeLaunchId).catch((error: unknown) => {
          logger.warn("bots.launch_status_read_failed", { botId: bot.id, launchId: activeLaunchId, error: errorText(error) });
          return null;
        });
        if (record && (record.state === "failed" || record.state === "cancelled" || record.state === "done")) {
          if (launchesAsked.get(bot.id)?.launchId === activeLaunchId) launchesAsked.delete(bot.id);
          activeLaunchId = null;
        }
      }
    }
    // One launch request per scout: concurrent sends share the in-flight promise
    // so neither starts a second computer or reports success before confirmation.
    if (!activeLaunchId) {
      let pending = launchesInFlight.get(bot.id);
      if (!pending) {
        const launchId = options?.launchId || randomUUID();
        const proofMessageId = entry.personStart === true
          && bot.createdBy.kind === "person"
          && typeof options?.adProofMessageId === "string"
          && AD_PROOF_ID_PATTERN.test(options.adProofMessageId.trim())
          ? options.adProofMessageId.trim()
          : null;
        const adProof = proofMessageId && AD_PROOF_ID_PATTERN.test(launchId)
          ? { chatId: launchId, messageId: proofMessageId }
          : undefined;
        const runPending = (async (): Promise<string | null> => {
          const api = await deps.cloudApi();
          if ((launchCancelGeneration.get(bot.id) ?? 0) !== startGen) return null;
          if (!api) {
            if (options?.surfaceLaunchError && !inQueue) {
              throw new BotCallError(`Sign in to ${BRAND.NAME} to start ${bot.name} on ${BRAND.CLOUD_NAME}.`, "home_offline");
            }
            return null;
          }
          const startOne = (id: string) => api.startLaunch({
            launchId: id,
            kind: "bot",
            bot: { botId: bot.id, name: bot.name, projectOrigin: bot.project?.origin ?? null },
            ...(bot.home?.kind === "cloud" ? cloudSizeFieldsOf(bot.home) : {}),
            ...(adProof ? { adProof: { ...adProof, chatId: id } } : {}),
          } as Parameters<CloudApiClient["startLaunch"]>[0]);
          let started = await startOne(launchId);
          // A window can name its scout's last launch, which is done and whose
          // computer may be deleted: a fresh start makes one, or answers the
          // computer that still exists.
          if (options?.launchId && started?.state === "done" && started.launchId === launchId
            && (launchCancelGeneration.get(bot.id) ?? 0) === startGen) started = await startOne(randomUUID());
          const state = isRecord(started) && typeof started.state === "string" ? started.state : null;
          if (state === "failed" || state === "cancelled") {
            launchesAsked.delete(bot.id);
            const reason = isRecord(started) && typeof started.error === "string" && started.error.trim()
              ? started.error.trim()
              : `Couldn't start ${bot.name}'s ${BRAND.CLOUD_NAME} computer.`;
            throw new BotCallError(reason, "launch_failed");
          }
          const resolvedId = (started && typeof started.launchId === "string" && started.launchId) || launchId;
          // If the person cancelled while `startLaunch` was in flight, never
          // cache the cancelled launch id for subsequent fresh sends.
          if ((launchCancelGeneration.get(bot.id) ?? 0) === startGen) {
            launchesAsked.set(bot.id, { at: now(), launchId: resolvedId });
          }
          logger.info("bots.cloud_home_relaunched", { botId: bot.id, launchId: resolvedId });
          return resolvedId;
        })();
        pending = runPending.finally(() => {
          if (launchesInFlight.get(bot.id) === pending) launchesInFlight.delete(bot.id);
        });
        launchesInFlight.set(bot.id, pending);
      }
      try {
        activeLaunchId = await pending;
      } catch (error) {
        const sameGen = (launchCancelGeneration.get(bot.id) ?? 0) === startGen;
        if (sameGen) launchesAsked.delete(bot.id);
        logger.warn("bots.cloud_home_relaunch_failed", { botId: bot.id, error: errorText(error) });
        if (options?.surfaceLaunchError && !inQueue) {
          if (sameGen && !alreadyHeld) {
            // Drop only an entry this call added; a retry on an already-held
            // start keeps it held if the new launch is refused immediately.
            deferred.remove(entry.ask.botId, entry.ask.requestId);
          }
          if (error instanceof BotCallError) throw error;
          throw new BotCallError(errorText(error) || `Couldn't start ${bot.name}'s ${BRAND.CLOUD_NAME} computer.`, "launch_failed");
        }
      }
    }
    return { ...stored, launchId: activeLaunchId };
  };

  const warnedMovedPersonStart = new Set<string>();
  /** One try at a kept entry, on a registry change (`deferred.flush`). */
  const attemptDeferred = async (entry: DeferredAsk): Promise<DeferredAttempt> => {
    const resolution = resolve(entry.ask.botId);
    if (resolution.kind === "deleted" || resolution.kind === "unknown") return "dropped";
    if (resolution.kind === "machine") {
      if (entry.personStart) {
        // Remote brains are refused `bots.chat.send` by policy, so keep the person's
        // held message on disk rather than dropping it.
        const warnKey = `${entry.ask.botId}:${entry.ask.requestId}:${resolution.home.deviceId}`;
        if (!warnedMovedPersonStart.has(warnKey)) {
          warnedMovedPersonStart.add(warnKey);
          logger.warn("bots.person_start_moved_to_machine", { botId: entry.ask.botId, targetDeviceId: resolution.home.deviceId });
        }
        return "kept";
      }
      const machine = await findAccountMachine(resolution.home);
      if (!machine?.online) return "kept";
      const { result, kept } = await deliver(entry.ask, entry);
      if (kept || (!result.accepted && result.code === "home_offline")) return "kept";
      return result.accepted ? "taken" : "dropped";
    }
    const ready = resolution.kind === "cloud" && Boolean(resolution.home.machineKey && cloudStatusSessionId(resolution.bot, resolution.home));
    if (!ready && resolution.kind !== "local") return "kept";
    if (entry.personStart) {
      // Readied for the person's queued message(s): a local home takes each
      // message cleanly (never dropping a 2nd message typed while booting).
      if (resolution.kind === "local") {
        if (deps.moveRefusal?.()) return "kept";
        const sent = await localHost(entry.ask.botId, resolution).then(async (host) => {
          const sessionId = await scoutSessionId(entry.ask.botId, host, { create: true }) as string;
          const sendId = entry.clientSendId || entry.ask.requestId;
          if (await hasStoredClientSendId(entry.ask.botId, host, sessionId, sendId)) return true;
          // Taken back while the scout's chat opened.
          if (!deferred.holds(entry)) return true;
          assertSendTaken(await host.chat.sendMessage(
            { sessionId, text: entry.ask.text.slice(0, BOT_ASK_MAX_TEXT_CHARS), clientSendId: sendId } as never,
            { routeActiveToSteer: true, awaitDispatch: false } as never,
          ));
          return true;
        }).catch((error: unknown) => {
          logger.warn("bots.person_start_local_send_failed", { botId: entry.ask.botId, error: errorText(error) });
          return false;
        });
        return sent ? "taken" : "kept";
      }
      if (resolution.kind === "cloud") {
        const sent = await sendPersonStart(resolution.bot, resolution.home, entry.ask.text, entry.ask.requestId);
        if (sent.outcome === "sent") return "taken";
        if (sent.outcome === "gone") {
          await clearGoneCloudHome(resolution.bot.id, resolution.home);
          if (deferred.holds(entry)) await relaunchAndDefer(entry, resolution.bot, true);
        }
        return sent.outcome === "refused" && FINAL_QUEUE_REFUSAL_CODES.has(sent.code) ? { refused: sent.message } : "kept";
      }
      return "kept";
    }
    const { result, kept } = await deliver(entry.ask, entry);
    if (kept) return "kept";
    return result.accepted ? "taken" : "dropped";
  };

  const deferred = createBotDeferredQueue({
    stateDir: deps.stateDir,
    now,
    logger,
    attempt: attemptDeferred,
    isDisposed: () => disposed,
    isGone: (botId) => ["deleted", "unknown"].includes(resolve(botId).kind),
    onRefused: () => emit({ kind: "registry" }),
  });

  const heldStart = (entry: DeferredAsk): { text: string; at: string; clientSendId: string | null; sentAs: string } => ({
    text: entry.ask.text,
    at: new Date(entry.at).toISOString(),
    clientSendId: typeof entry.clientSendId === "string" && entry.clientSendId.trim() ? entry.clientSendId.trim() : null,
    sentAs: personStartMessageId(entry.ask.botId, entry.ask.requestId),
  });
  /** The person's first messages this brain still keeps for one scout (`personStart`), oldest first. */
  const heldStarts = (botId: BotId): Array<ReturnType<typeof heldStart>> =>
    deferred.read()
      .filter((entry) => entry.personStart === true && entry.ask.botId === botId)
      .sort((left, right) => left.at - right.at)
      .map(heldStart);

  /** Sends the asks kept here whose scout now has a cloud home with a chat. On a registry change only. */
  const flushDeferred = (): Promise<void> => deferred.flush();

  /* ── A new scout's first message ── */

  /** The port's start (the `createBot` tool, an agent): the job goes as an ask, here or to the scout's home. */
  const startScout = async (botId: BotId, firstMessage: string): Promise<void> => {
    const text = firstMessage.trim();
    if (!text) return;
    const result = await ask(agentStartAsk(botId, text));
    if (!result.accepted) throw new Error(result.message);
  };

  /** The last send of each scout in `queuePersonStart`: the next one waits until it has its place. */
  const personStartTurns = new Map<BotId, Promise<unknown>>();
  type PersonStartAnswer = { delivery: "queued_cloud"; launchId: string | null };

  /**
   * The person's first message to a new scout on a resting DAEX Cloud home
   * this brain can't reach directly: the account's queue keeps it as the
   * person's own queued message (what their `chat.send` queues), not as an
   * ask. A home with no chat yet (a new computer) gets it once its home and
   * chat are written; the computer is started meanwhile.
   *
   * One at a time for each scout, from the moment it comes in: the next one
   * goes on once this one is sent, refused or kept, so it can't pass it. It
   * does not wait for the start of a computer (`answer`), which takes minutes.
   */
  const queuePersonStart = async (
    botId: BotId,
    text: string,
    clientSendId?: string | null,
    requestedLaunchId?: string | null,
  ): Promise<PersonStartAnswer> => {
    const at = now();
    const turn = (personStartTurns.get(botId) ?? Promise.resolve())
      .then(() => placePersonStart(botId, text, at, clientSendId, requestedLaunchId));
    personStartTurns.set(botId, turn.catch(() => undefined));
    return await (await turn).answer;
  };

  const placePersonStart = async (
    botId: BotId,
    text: string,
    at: number,
    clientSendId?: string | null,
    requestedLaunchId?: string | null,
  ): Promise<{ answer: PersonStartAnswer | Promise<PersonStartAnswer> }> => {
    const resolution = resolve(botId);
    if (resolution.kind !== "cloud") throw new BotCallError(`That ${BRAND.BOT_NOUN} doesn't live on ${BRAND.CLOUD_NAME}.`, "bot_not_hosted_here");
    const bot = resolution.bot;
    const sessionId = cloudStatusSessionId(bot, resolution.home);
    const machineKey = resolution.home.machineKey;
    const trimmedText = text.trim().slice(0, BOT_ASK_MAX_TEXT_CHARS);
    const requestId = clientSendId
      ? `personstart-${botId}-${clientSendId}`
      : `personstart-${botId}-${createHash("sha256").update(trimmedText).digest("hex").slice(0, 16)}`;
    const adProofMessageId = clientSendId && AD_PROOF_ID_PATTERN.test(clientSendId)
      ? clientSendId
      : personStartMessageId(bot.id, requestId);
    const entry: DeferredAsk = {
      ask: { ...agentStartAsk(botId, text), requestId },
      at,
      personStart: true,
      ...(clientSendId ? { clientSendId } : {}),
    };
    const keep = (): PersonStartAnswer => {
      const stored = keptForLater(entry, false);
      if (!stored.result.accepted) throw new BotCallError(stored.result.message, "home_offline");
      return { delivery: "queued_cloud", launchId: null };
    };
    // Kept before its first wait, so it has its place while the computer starts.
    const keepAndStart = async (): Promise<PersonStartAnswer> => {
      const stored = await relaunchAndDefer(entry, bot, false, { surfaceLaunchError: true, launchId: requestedLaunchId, adProofMessageId });
      if (!stored.result.accepted) throw new BotCallError(stored.result.message, "home_offline");
      return { delivery: "queued_cloud", launchId: stored.launchId ?? null };
    };
    if (!machineKey || !sessionId) return { answer: keepAndStart() };
    if (!(await deps.cloudApi())) throw new BotCallError(`Sign in to ${BRAND.NAME} to reach ${bot.name} on ${BRAND.CLOUD_NAME}.`, "home_offline");
    // Messages still kept here were typed first, so this one is kept behind them, and the next pass (2 s) sends them all in order.
    // Not tried here: a server that doesn't answer would hold the person for each kept message's whole time limit.
    if (heldStarts(botId).length) return { answer: keep() };
    const sent = await sendPersonStart(bot, resolution.home, text, requestId);
    if (sent.outcome === "gone") {
      await clearGoneCloudHome(bot.id, resolution.home);
      return { answer: keepAndStart() };
    }
    if (sent.outcome === "refused") throw new BotCallError(sent.message, sent.code);
    // Sent again after a refusal: the refused copy is over.
    if (sent.outcome === "sent") deferred.remove(botId, requestId);
    // Not taken now: kept here and sent when the scout's home or status changes.
    if (sent.outcome === "failed") return { answer: keep() };
    return { answer: { delivery: "queued_cloud", launchId: null } };
  };

  type PersonStartSendOutcome =
    | { outcome: "sent" }
    | { outcome: "gone" }
    | { outcome: "failed" }
    | { outcome: "refused"; code: string; message: string };

  /**
   * The person's queued message (no `origin`, no `botAsk`: theirs) into the
   * scout's cloud chat via the account queue (`POST /cloud/chats/:m/:c/messages`),
   * which wakes the cloud computer if asleep and triggers an immediate drain on
   * it. Peer `callOnMachine(chat.send)` is intentionally not used here because
   * remote brains (`remoteBrain: true`) are refused `bots.chat.send` by policy.
   */
  const sendPersonStart = async (
    bot: BotSummary,
    home: Extract<BotHome, { kind: "cloud" }>,
    text: string,
    requestId?: string | null,
  ): Promise<PersonStartSendOutcome> => {
    const sessionId = cloudStatusSessionId(bot, home);
    if (!home.machineKey || !sessionId) return { outcome: "failed" };
    const messageId = personStartMessageId(bot.id, requestId);
    const trimmed = text.slice(0, BOT_ASK_MAX_TEXT_CHARS);
    const api = await deps.cloudApi();
    if (!api) return { outcome: "failed" };
    try {
      await api.sendChatMessage(home.machineKey, sessionId, {
        messageId,
        text: trimmed,
      });
      return { outcome: "sent" };
    } catch (error) {
      const code = isRecord(error) && typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "";
      if (code === CLOUD_BOT_COMPUTER_GONE_CODE) return { outcome: "gone" };
      const status = isRecord(error) && typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : null;
      const message = error instanceof Error && error.message.trim() ? error.message.trim() : "";
      // The awake cap passes: a kept message is tried again, but the person who sends now is told.
      const permanentRefusal = FINAL_QUEUE_REFUSAL_CODES.has(code) || code === "too_many_awake"
        || (status !== null && status >= 400 && status < 500 && !PERSON_START_TRANSIENT_STATUSES.has(status) && Boolean(message));
      if (permanentRefusal) {
        logger.warn("bots.person_start_refused", { botId: bot.id, code, status, error: message || errorText(error) });
        return {
          outcome: "refused",
          code: code || "launch_failed",
          message: message || `Couldn't send that message to ${bot.name} on ${BRAND.CLOUD_NAME}.`,
        };
      }
      logger.warn("bots.person_start_queue_failed", { botId: bot.id, code, status, error: errorText(error) });
      return { outcome: "failed" };
    }
  };

  const port: BotHostPort = {
    writeRegistry: (writes: BotRegistryWrite[]) => registry.write(writes),
    call: portCall,
    ask,
    startScout,
  };

  /* ── Status rows and events (`botStatusThrottle.ts` keeps their pace) ── */

  /** The phone push of a scout hosted here: its home only, once per "needs you", never when muted. */
  const pushes = createBotPushes({
    send: deps.sendPush ?? null,
    target: (botId) => {
      const bot = registry.get(botId);
      if (!bot || registry.isDeleted(botId) || !bot.home || !homeIsHere(bot.home)) return null;
      return { name: bot.name, muted: bot.muted === true };
    },
    localDeviceId: deps.localDeviceId,
    logger,
  });

  const statuses = createBotStatusThrottle({
    now,
    emit: (botId, status) => emit({ kind: "status", botId, status }),
    canWriteRow: () => registry.available(),
    writeRow: (botId, status) => registry.write([{ part: "status", botId, value: status }]),
    logger,
    isDisposed: () => disposed,
  });

  /** Keeps `lastReplySeq` strictly monotonic across home moves and restarts so unread marks never stall. */
  const lastReplyState = new Map<BotId, { sessionId: string | null; localSeq: number; at: string | null; emittedSeq: number }>();

  /**
   * The home brain's status for one scout. Working, needs you and a new
   * reply go to subscribers at once and to the row at most once per 2 s; a
   * change of only the activity line goes out (both) at most once per 10 s.
   */
  const noteStatus = (botId: BotId, change: Omit<BotStatus, "v" | "homeDeviceId">): void => {
    if (disposed) return;
    const deviceId = deps.localDeviceId();
    const resolution = resolve(botId);
    if (resolution.kind !== "local") return;
    const prevBot = registry.get(botId);
    const prevStatus = prevBot?.status ?? null;
    const prevFloor = Math.max(prevStatus?.lastReplySeq ?? 0, prevBot?.readSeq ?? 0);
    const tracked = lastReplyState.get(botId) ?? null;
    let lastReplySeq: number;
    let lastReplyAt: string | null;
    if (change.lastReplySeq <= 0) {
      lastReplySeq = Math.max(tracked?.emittedSeq ?? 0, prevStatus?.lastReplySeq ?? 0);
      lastReplyAt = tracked?.at ?? prevStatus?.lastReplyAt ?? null;
    } else if (tracked && tracked.sessionId === change.sessionId && change.lastReplySeq === tracked.localSeq && change.lastReplyAt === tracked.at) {
      lastReplySeq = tracked.emittedSeq;
      lastReplyAt = change.lastReplyAt;
    } else if (!tracked && prevStatus && prevStatus.sessionId === change.sessionId && prevStatus.lastReplyAt === change.lastReplyAt) {
      lastReplySeq = Math.max(change.lastReplySeq, prevStatus.lastReplySeq);
      lastReplyAt = change.lastReplyAt;
    } else if (!tracked && prevStatus?.lastReplyAt && change.lastReplyAt && change.lastReplyAt <= prevStatus.lastReplyAt) {
      lastReplySeq = Math.max(change.lastReplySeq, prevStatus.lastReplySeq);
      lastReplyAt = prevStatus.lastReplyAt;
    } else {
      const floor = Math.max(tracked?.emittedSeq ?? 0, prevFloor);
      lastReplySeq = Math.max(change.lastReplySeq, floor + 1);
      lastReplyAt = change.lastReplyAt;
    }
    lastReplyState.set(botId, { sessionId: change.sessionId, localSeq: change.lastReplySeq, at: lastReplyAt, emittedSeq: lastReplySeq });
    // Only the scout's home writes its row. A project CTO with no home row yet
    // is hosted wherever its checkout is (as before scouts): it writes too.
    const status: BotStatus = {
      v: 1,
      homeDeviceId: deviceId ?? "",
      ...change,
      lastReplySeq,
      lastReplyAt,
      activity: change.activity ?? null,
      notice: statuses.noticeOf(botId),
      ...(texting ? { texts: true as const } : {}),
    };
    if (!status.working && brainMovesPending.has(botId)) {
      void moveScoutModel(botId).catch((error: unknown) => logger.warn("bots.brain_move_failed", { botId, error: errorText(error) }));
    }
    // Read before this status is written: after a restart, a "needs you" already on the account is not news.
    pushes.noteStatus(botId, status, prevStatus);
    statuses.note(botId, status);
  };

  const texting = deps.texts
    ? createBotTexting({
      ...deps.texts,
      texting: () => registry.read().texting ?? null,
      pull: () => registry.synced(),
      isHere: (botId) => resolve(botId).kind === "local",
      isDeleted: (botId) => registry.isDeleted(botId),
      host: async (botId) => {
        const resolution = resolve(botId);
        if (resolution.kind !== "local") throw new BotCallError(`This ${BRAND.BOT_NOUN} doesn't live here.`, "unavailable");
        const host = await localHost(botId, resolution);
        return {
          chat: host.chat,
          sessionId: await scoutSessionId(botId, host, { create: true }) as string,
          attachmentsDir: projectAttachmentsDir(host.runtime.projectRoot),
        };
      },
      api: deps.cloudApi,
      stateDir: deps.stateDir,
      movingOut: () => Boolean(deps.moveRefusal?.()),
      ...(deps.scoutsArriving ? { arriving: deps.scoutsArriving } : {}),
      now,
    })
    : null;

  /** Hear one chat service's scouts: their status goes to the account and to subscribers, and the texted one's answers to the person's phone. */
  const attachChatService = (chat: ScoutChatEvents): (() => void) => {
    try {
      const stopStatus = chat.onBotStatusChange((botId, change) => noteStatus(botId, change));
      const stopTexts = texting && chat.subscribeToEvents
        ? chat.subscribeToEvents(texting.noteEvent, { includeInternalLifecycle: true })
        : null;
      return () => {
        stopStatus();
        stopTexts?.();
      };
    } catch (error) {
      logger.warn("bots.status_attach_failed", { error: errorText(error) });
      return () => {};
    }
  };

  /**
   * `daex notify` from a scout's own chat (hosted here): the push goes out as
   * the scout (its name, one line, opening the scout), the same way on every
   * phone, and the line lands on its status row so every desktop shows it.
   * Null when the chat isn't a scout's hosted here; the caller sends the plain
   * notification then.
   */
  const notifyFromChat = async (sessionId: string, args: { title?: unknown; body?: unknown }): Promise<(BotNotifyResult & { scout: string }) | null> => {
    const id = sessionId.trim();
    if (!id || disposed) return null;
    const botId = statuses.botOfSession(id);
    if (!botId || resolve(botId).kind !== "local") return null;
    const problem = customNotificationProblem({ title: args.title, body: args.body });
    if (problem) throw new Error(problem);
    const title = String(args.title).trim();
    const body = typeof args.body === "string" ? args.body.trim() || null : null;
    const result = await pushes.notify(botId, title, body);
    // Hosted here but not its home (a project CTO with no home row): the plain notification, as before scouts.
    if (result.notHome) return null;
    const name = registry.get(botId)?.name ?? BRAND.BOT_NOUN;
    // Muted: no push and no desktop notification; the chat still reads it.
    const line = result.muted ? null : botNoticeLine(title, body);
    if (line) statuses.setNotice(botId, line, new Date(now()).toISOString());
    return { ...result, scout: name };
  };

  /**
   * `daex scouts text` from a scout's own chat (hosted here): a text to the
   * person's phone. Null when the chat isn't the scout the person texts.
   */
  const textFromChat = async (sessionId: string, args: { text?: unknown; filePath?: unknown }): Promise<{ sent: true } | null> => {
    if (!texting || disposed || !sessionId.trim()) return null;
    const text = typeof args.text === "string" ? args.text.trim() : "";
    const filePath = typeof args.filePath === "string" && args.filePath.trim() ? args.filePath.trim() : null;
    if (!text && !filePath) throw new Error("There's nothing to text.");
    return await texting.sendFromScout(sessionId.trim(), { text, filePath });
  };

  /**
   * `daex scouts texting [setup]` from a scout's own chat (hosted here): how
   * texting stands, or the setup card. Null when the chat isn't a scout's.
   */
  const textingFromChat = async (sessionId: string, args: { setup?: unknown; timeoutMs?: unknown }): Promise<ScoutTextingReport | ScoutTextingSetupResult | null> => {
    const id = sessionId.trim();
    if (!texting || disposed || !id) return null;
    const botId = statuses.botOfSession(id);
    if (!botId || resolve(botId).kind !== "local") return null;
    if (args.setup !== true) return await texting.report(botId);
    return await texting.setUp(botId, registry.get(botId)?.name ?? BRAND.BOT_NOUN, typeof args.timeoutMs === "number" ? args.timeoutMs : undefined);
  };

  /* ── A scout's model: its `bots.brain.<id>` row and its identity, kept the same on its home ── */

  /**
   * What the home last saw of one scout's model: the brain row's stamp, and
   * its own pick (`modelPreferences`) with when that last changed here.
   * Saved (`brain-mirror.json`), so a boot can tell which side changed while
   * the brain was down.
   */
  type BrainMemo = { rowStamp: string | null; prefsKey: string; prefsAt: string };
  type BrainState = Pick<BotServiceSet["state"], "getIdentity" | "updateIdentity">;
  const brainMemoPath = path.join(deps.stateDir, BRAIN_MIRROR_FILE);
  const brainHosts = new Map<BotId, BrainState>();
  /** Scouts whose new model waits for the running turn to end. */
  const brainMovesPending = new Set<BotId>();
  let brainMemos: Map<BotId, BrainMemo> | null = null;
  const readBrainMemos = (): Map<BotId, BrainMemo> => {
    if (brainMemos) return brainMemos;
    brainMemos = new Map();
    try {
      const raw = JSON.parse(fs.readFileSync(brainMemoPath, "utf8")) as unknown;
      if (isRecord(raw)) {
        for (const [id, memo] of Object.entries(raw)) {
          if (!isBotId(id) || !isRecord(memo) || typeof memo.prefsKey !== "string" || typeof memo.prefsAt !== "string") continue;
          brainMemos.set(id, { rowStamp: typeof memo.rowStamp === "string" ? memo.rowStamp : null, prefsKey: memo.prefsKey, prefsAt: memo.prefsAt });
        }
      }
    } catch {
      // None yet.
    }
    return brainMemos;
  };
  const rememberBrain = (botId: BotId, memo: BrainMemo): void => {
    const memos = readBrainMemos();
    const before = memos.get(botId);
    if (before && before.rowStamp === memo.rowStamp && before.prefsKey === memo.prefsKey && before.prefsAt === memo.prefsAt) return;
    memos.set(botId, memo);
    try {
      fs.mkdirSync(deps.stateDir, { recursive: true, mode: 0o700 });
      writeFileAtomic(brainMemoPath, JSON.stringify(Object.fromEntries(memos)), { mode: 0o600 });
    } catch (error) {
      logger.warn("bots.brain_memo_write_failed", { botId, error: errorText(error) });
    }
  };
  // Keep the persisted model|effort shape for an unchanged non-key Scout.
  // Otherwise the first boot after upgrade looks like a fresh local edit.
  const brainKey = (brain: { modelId?: string | null; reasoningEffort?: string | null; useApiKey?: boolean } | null | undefined): string =>
    `${brain?.modelId?.trim() ?? ""}|${brain?.reasoningEffort?.trim() ?? ""}${brain?.useApiKey === true ? "|default-key" : ""}`;
  const prefsKeyOf = (prefs: CtoModelPreferences | null | undefined): string => brainKey({
    modelId: prefs?.modelId ?? null,
    reasoningEffort: prefs?.reasoningEffort ?? null,
    ...(botBrainPreferencesUseApiKey(prefs) ? { useApiKey: true } : {}),
  });
  const rowUsesApiKey = (row: BotBrain | null | undefined): boolean =>
    row?.useApiKey === true && botBrainNativeProvider(row.modelId) !== null;
  /**
   * A model this home can seat the scout on: one the registry knows, on a
   * provider that takes a live redirect (the same wherever the scout runs).
   */
  const runnableHere = (modelId: string): boolean => {
    const descriptor = getModelById(modelId);
    return descriptor ? providerSupportsLiveRedirect(resolveChatProviderForDescriptor(descriptor).provider) : false;
  };

  /** Moves the scout's chat onto its identity's model now when idle, else when its turn ends. Never mid-turn. */
  const moveScoutModel = async (botId: BotId): Promise<void> => {
    const resolution = resolve(botId);
    if (resolution.kind !== "local") return;
    const host = await localHost(botId, resolution);
    const session = (await host.chat.listBotSessions(botId))[0] ?? null;
    if (!session) return;
    if (session.status === "active") {
      brainMovesPending.add(botId);
      return;
    }
    brainMovesPending.delete(botId);
    // The ensure reconciles an idle chat with the identity's pick (`ensureIdentitySession`).
    const ensureArgs: ScoutEnsureArgs = {
      identityKey: "cto",
      botId,
      laneId: await host.laneId(),
      permissionMode: "full-auto",
      ...(launchUsesApiKey(botId, host) ? { credentialId: DEFAULT_API_CREDENTIAL_ID } : {}),
    };
    await host.chat.ensureIdentitySession(ensureArgs);
  };

  /**
   * One scout's model on its home. The brain row and the identity's pick
   * agree: nothing to do. They differ: the newer side wins, by stamp (the
   * row's `updatedAt` against when the pick last changed here). A newer row
   * is applied to the identity, and the chat moves from its next turn; a row
   * naming a model this home cannot run is left with one log line and the
   * row is written back with the model the scout keeps. A newer pick (a
   * change made here) is written to the row.
   */
  const syncBrain = (botId: BotId): void => {
    const state = brainHosts.get(botId);
    if (!state || disposed || !registry.available() || registry.isDeleted(botId)) return;
    const bot = registry.get(botId);
    if (!bot) return;
    let identity: CtoIdentity;
    try {
      identity = state.getIdentity();
    } catch (error) {
      logger.warn("bots.brain_identity_read_failed", { botId, error: errorText(error) });
      return;
    }
    const prefs = identity.modelPreferences;
    const prefsKey = prefsKeyOf(prefs);
    const row: BotBrain | null = bot.brain;
    const rowApiKey = rowUsesApiKey(row);
    const rowKey = row ? brainKey({ modelId: row.modelId, reasoningEffort: row.reasoningEffort, ...(rowApiKey ? { useApiKey: true } : {}) }) : null;
    const rowStamp = registry.rowStamp?.("brain", botId) ?? null;
    const memo = readBrainMemos().get(botId) ?? null;
    // The pick changed here since last seen: that change is now.
    const prefsAt = memo ? (memo.prefsKey === prefsKey ? memo.prefsAt : new Date(now()).toISOString()) : identity.updatedAt;
    if (rowKey === prefsKey) {
      rememberBrain(botId, { rowStamp, prefsKey, prefsAt });
      return;
    }
    // A home with no pick of its own (a new scout, a CTO's first boot here) takes the row.
    const rowIsNew = Boolean(row?.modelId)
      && (!prefs?.modelId || (rowStamp != null && rowStamp !== memo?.rowStamp && rowStamp > prefsAt));
    const writeRowFromPick = (): void => {
      const modelId = botBrainModelIdForPreferences(prefs);
      if (!prefs?.modelId || !modelId) {
        if (prefs?.modelId && memo?.prefsKey !== prefsKey) {
          logger.warn("bots.brain_row_model_not_syncable", { botId });
        }
        rememberBrain(botId, { rowStamp, prefsKey, prefsAt });
        return;
      }
      const useApiKey = botBrainPreferencesUseApiKey(prefs) && botBrainNativeProvider(modelId) !== null;
      const value: BotBrain = {
        modelId,
        reasoningEffort: prefs.reasoningEffort ?? null,
        ...(useApiKey ? { useApiKey: true as const } : {}),
      };
      // The row's change notice brings the new stamp back here.
      rememberBrain(botId, { rowStamp, prefsKey, prefsAt });
      void registry.write([{ part: "brain", botId, value }]).catch((error: unknown) => {
        logger.warn("bots.brain_row_write_failed", { botId, error: errorText(error) });
      });
    };
    if (!rowIsNew || !row?.modelId) {
      writeRowFromPick();
      return;
    }
    if (!runnableHere(row.modelId)) {
      if (memo?.rowStamp !== rowStamp) logger.warn("bots.brain_row_model_not_runnable", { botId, modelId: row.modelId });
      writeRowFromPick();
      return;
    }
    try {
      state.updateIdentity({
        modelPreferences: {
          modelId: row.modelId,
          reasoningEffort: row.reasoningEffort ?? null,
          ...(rowApiKey ? { credentialId: DEFAULT_API_CREDENTIAL_ID } : {}),
        } as never,
      });
    } catch (error) {
      logger.warn("bots.brain_row_apply_failed", { botId, modelId: row.modelId, error: errorText(error) });
      return;
    }
    const applied = prefsKeyOf(state.getIdentity().modelPreferences);
    rememberBrain(botId, { rowStamp, prefsKey: applied, prefsAt: rowStamp ?? prefsAt });
    if (applied !== rowKey) {
      logger.warn("bots.brain_row_model_not_runnable", { botId, modelId: row.modelId });
      return;
    }
    void moveScoutModel(botId).catch((error: unknown) => logger.warn("bots.brain_move_failed", { botId, error: errorText(error) }));
  };

  /**
   * A scout's identity on its home, for its model: checked now (the boot) and
   * on every registry change; `noteIdentityChanged` after any identity write
   * here (a model picked on the home writes the row). Returns the stop.
   */
  const attachBrain = (botId: BotId, state: BrainState): { noteIdentityChanged: () => void; stop: () => void } => {
    brainHosts.set(botId, state);
    queueMicrotask(() => syncBrain(botId));
    return {
      noteIdentityChanged: () => {
        if (brainHosts.get(botId) === state) syncBrain(botId);
      },
      stop: () => {
        if (brainHosts.get(botId) === state) brainHosts.delete(botId);
        brainMovesPending.delete(botId);
      },
    };
  };

  // A scout that moved here off DAEX Cloud frees the computer it left (through the account server),
  // ONLY after its whole conversation is proved readable from this new home or the account.
  const leftComputers = createBotComputerReleaser({
    listBots: () => (registry.available() ? registry.read().bots : []),
    hostsHere: (botId) => {
      try {
        return resolve(botId).kind === "local";
      } catch (error) {
        // "No" frees nothing. This runs as the router is built, so a throw here would end the start.
        logger.warn("bots.left_computer_resolve_failed", { botId, error: errorText(error) });
        return false;
      }
    },
    cloudApi: deps.cloudApi,
    proveConversationSafe: async (bot, computer, api) => {
      return await proveCloudBotConversationSafe({
        bot,
        computer,
        api,
        logger,
        ensureAdoptedAndImported: async (hint) => {
          const resolution = resolve(bot.id);
          if (resolution.kind !== "local") return { adopted: false, localEventCount: 0, fullImported: false };
          const host = await localHost(bot.id, resolution);
          const copyService = host.set.accountCopy;
          const chatBotId = host.host === "project" ? null : bot.id;
          const countLocalEvents = async (): Promise<number> => {
            const session = (await host.chat.listBotSessions(chatBotId))[0];
            if (!session) return 0;
            const history = await host.chat.getChatEventHistory(session.sessionId, { maxEvents: 5 }).catch(() => null);
            return history?.events?.length ?? 0;
          };
          const hasFullImportRecord = (): boolean => {
            if (!copyService) return false;
            const taken = copyService.takenRecord();
            if (!taken) return false;
            if (bot.home?.chosenAt && taken.forChosenAt !== bot.home.chosenAt) return false;
            if (taken.transcript !== "full") return false;
            // Tie full-import proof to the specific former computer/session being checked.
            if (hint.sessionId && taken.sourceSessionId && taken.sourceSessionId !== hint.sessionId) return false;
            if (hint.machineKey && taken.sourceMachineKey && taken.sourceMachineKey !== hint.machineKey) return false;
            return true;
          };
          let adopted = Boolean(copyService && copyService.isTakenForCurrentHome());
          let localEventCount = await countLocalEvents();
          let fullImported = hasFullImportRecord();
          if (!adopted || (hint.sessionId && (localEventCount === 0 || !fullImported))) {
            if (copyService) {
              const adoptRes = await copyService.adopt({
                home: bot.home,
                fromHome: {
                  machineKey: hint.machineKey,
                  cloudInstanceId: hint.cloudInstanceId,
                  sessionId: hint.sessionId,
                },
              });
              adopted = copyService.isTakenForCurrentHome();
              fullImported = hasFullImportRecord() || adoptRes.transcript === "full";
            }
            localEventCount = await countLocalEvents();
          }
          return { adopted, localEventCount, fullImported };
        },
      });
    },
    logger,
  });

  /** After an update, the rows an older build wrote for this computer's scouts say they can text now, without waiting for a reply. */
  const markedTexting = new Set<BotId>();
  const markTexting = (): void => {
    if (!texting || disposed || !registry.available()) return;
    for (const bot of registry.read().bots) {
      // One told since this start says so itself, and the row here may be older than it.
      if (!bot.status || bot.status.texts || markedTexting.has(bot.id) || statuses.hasTold(bot.id) || !homeIsHere(bot.home)) continue;
      markedTexting.add(bot.id);
      void registry.write([{ part: "status", botId: bot.id, value: { ...bot.status, texts: true } }]).catch((error: unknown) => {
        markedTexting.delete(bot.id);
        logger.warn("bots.texting_mark_failed", { botId: bot.id, error: errorText(error) });
      });
    }
  };

  const stopRegistry = registry.onChange(() => {
    leftComputers.noteRegistry();
    texting?.refresh();
    markTexting();
    // Only a scout whose brain row moved (or not yet seen): status rows change every few seconds.
    for (const botId of brainHosts.keys()) {
      const memo = readBrainMemos().get(botId);
      if (!memo || (registry.rowStamp?.("brain", botId) ?? null) !== memo.rowStamp) syncBrain(botId);
    }
    emit({ kind: "registry" });
    void flushDeferred().catch((error: unknown) => logger.warn("bots.deferred_asks_flush_failed", { error: errorText(error) }));
  });
  // A move made while this brain was off: checked once at boot as well.
  leftComputers.noteRegistry();
  // After this start has set the project list it resolves scouts with.
  if (texting) setTimeout(() => {
    texting.refresh();
    markTexting();
  }, 0).unref?.();
  // Pre-existing deferred cloud asks on disk also get bounded fast-sync on boot.
  if (deferred.read().length > 0) ensureDeferredFastSync();

  /* ── A call into another project on this machine (`callInProject`) ── */

  type ActionCaller = (
    name: "run_ade_action" | "list_ade_actions",
    args: Record<string, unknown>,
    options?: { chatSessionId?: string | null },
  ) => Promise<unknown>;
  const actionCallers = new WeakMap<AdeRuntime, Promise<ActionCaller>>();
  const actionCallerFor = (runtime: AdeRuntime): Promise<ActionCaller> => {
    let pending = actionCallers.get(runtime);
    if (!pending) {
      pending = import("../../adeRpcServer")
        .then(({ createCtoActionCaller }) => createCtoActionCaller({ runtime, serverVersion: deps.serverVersion }) as Promise<ActionCaller>);
      pending.catch(() => actionCallers.delete(runtime));
      actionCallers.set(runtime, pending);
    }
    return pending;
  };

  /** Runs one action in another project open on THIS machine, as the CTO caller. */
  const callInProject = async (project: CtoProjectTarget, actionCall: CtoRemoteActionCall): Promise<unknown> => {
    const wantedScope = accountRepoScopeKey(project.origin);
    const wantedName = project.name?.trim().toLowerCase() || null;
    // The same repository under another of its addresses has the same CTO.
    const ctoOf = (scope: string): BotId => registry.canonicalId(ctoBotIdFor(scope));
    const isWantedRepo = (scope: string | null): boolean => Boolean(scope && wantedScope && (scope === wantedScope || ctoOf(scope) === ctoOf(wantedScope)));
    const records = deps.projects.list().filter((record) =>
      wantedScope ? isWantedRepo(accountRepoScopeKey(record.gitOriginUrl)) : Boolean(wantedName && record.displayName.trim().toLowerCase() === wantedName));
    const label = project.origin ?? project.name ?? "That project";
    if (!records.length) throw new Error(`${label} isn't on this computer. Name a machine where it is, or start a lane for it there.`);
    const record = pickLiveCheckout(records)!;
    const { runtime } = await deps.scopes.get(record.projectId);
    const caller = await actionCallerFor(runtime);
    const value = await caller("run_ade_action", {
      domain: actionCall.domain,
      action: actionCall.action,
      ...(actionCall.args ? { args: actionCall.args } : {}),
      ...(actionCall.arg !== undefined ? { arg: actionCall.arg } : {}),
    }, { chatSessionId: actionCall.callerChatSessionId ?? null });
    if (isRecord(value) && value.ok === false) {
      const error = isRecord(value.error) ? value.error : {};
      throw new Error(`${label} refused ${actionCall.domain}.${actionCall.action}: ${typeof error.message === "string" ? error.message : "the action failed."}`);
    }
    return isRecord(value) && "result" in value ? value.result : value;
  };

  /* ── A project CTO's look, for older clients ── */

  /**
   * A project CTO's look as the registry has it, written to its identity's
   * `avatar` (`botLookToLegacyAvatar`) so an older desktop or phone draws it.
   * Only when it differs; never the other way round.
   */
  const mirrorLegacyAvatar = (botId: BotId, state: Pick<AdeRuntime["ctoStateService"], "getIdentity" | "updateIdentity">): void => {
    const bot = registry.get(botId);
    if (!bot) return;
    try {
      const identity = state.getIdentity();
      const next = botLookToLegacyAvatar(bot.look, identity.avatar ?? null);
      const current = identity.avatar ?? null;
      if (current && current.shape === next.shape && current.color === next.color && current.eyes === next.eyes && current.energy === next.energy) return;
      state.updateIdentity({ avatar: next });
    } catch (error) {
      logger.warn("bots.legacy_avatar_mirror_failed", { botId, error: errorText(error) });
    }
  };

  /**
   * The live events of one scout's chat, for a client's push
   * (`bots.subscribeChatEvents`, `botChatEventRpc.ts`): this scout's own chat
   * only, hosted HERE only (`bot_not_hosted_here` otherwise: the client
   * subscribes on the scout's home). No replay: the client reads history
   * itself. A scout with no chat yet learns its chat id from the first event
   * of a chat it does not know, looked up at most once per
   * `CHAT_PUSH_LOOKUP_GAP_MS`. `cursor` and `epoch` say where in the scout's
   * buffer the stream starts, so a client that reconnects reads only the
   * events it missed (`chat.streamEvents` from its last cursor).
   */
  const subscribeChat = async (
    namedId: BotId,
    listener: (event: BufferedEvent) => void,
  ): Promise<{ stop: () => void; cursor: number; epoch: string }> => {
    const botId = registry.canonicalId(namedId);
    const resolution = resolve(botId);
    if (resolution.kind === "deleted" || resolution.kind === "unknown") {
      throw new BotCallError(`No live ${BRAND.BOT_NOUN} ${botId} is on this account.`, resolution.kind === "deleted" ? "bot_deleted" : "unknown_bot", "params");
    }
    if (resolution.kind !== "local") throw new BotCallError(`This ${BRAND.BOT_NOUN} doesn't live on this computer.`, "bot_not_hosted_here");
    const host = await localHost(botId, resolution);
    let sessionId = await scoutSessionId(botId, host, { create: false });
    let lookedUpAt = 0;
    let looking = false;
    let stopped = false;
    const buffer = host.runtime.eventBuffer;
    const cursor = buffer.latestCursor();
    const unsubscribe = buffer.subscribe((event) => {
      if (stopped || event.category !== "runtime") return;
      const eventSession = typeof event.payload.sessionId === "string" ? event.payload.sessionId : null;
      if (!eventSession) return;
      if (eventSession === sessionId) {
        listener(event);
        return;
      }
      // Its chat may be new since the subscribe: look once in a while, never per event.
      if (sessionId || looking || Date.now() - lookedUpAt < CHAT_PUSH_LOOKUP_GAP_MS) return;
      looking = true;
      lookedUpAt = Date.now();
      void scoutSessionId(botId, host, { create: false })
        .then((found) => {
          sessionId = found;
          if (!stopped && found === eventSession) listener(event);
        })
        .catch(() => {})
        .finally(() => { looking = false; });
    });
    const stop = () => {
      if (stopped) return;
      stopped = true;
      unsubscribe();
    };
    return { stop, cursor, epoch: buffer.epoch() };
  };

  /** Where a scout's chat lives on this machine; null when it is hosted elsewhere (or unknown, or deleted). Never boots. */
  const chatScope = (botId: BotId): ExternalChatScope | null => {
    const resolution = resolve(botId);
    if (resolution.kind !== "local") return null;
    return resolution.host === "project" ? { kind: "project", projectId: resolution.projectId } : { kind: "bots" };
  };

  /**
   * `bots.adoptChat`: a plain chat on this computer made a scout, its history
   * kept (`botAdoptChat.ts`). The person's own client only.
   */
  const adoptChat = async (raw: unknown, caller: BotsCallCaller): Promise<{ botId: BotId; sessionId: string }> => {
    const refusal = botsAdoptChatRefusal(caller);
    if (refusal) throw new BotCallError(refusal.message, refusal.kind === "role" ? "role_required" : "policy_refused", refusal.kind);
    try {
      return await adoptChatAsBot({
        registry,
        signedIn: () => deps.signedIn?.() ?? registry.available(),
        localDeviceId: deps.localDeviceId,
        ...(deps.localMachineName ? { localMachineName: deps.localMachineName } : {}),
        cloudInstanceId: deps.cloudInstanceId,
        locateChat: async (sessionId) => {
          const chats = deps.crossScopeChats();
          if (!chats) return null;
          // Try personal and already-booted scopes first; fall back to `findChat`
          // so an unbooted project Lead can still graduate without booting every project.
          const found = await chats.locateChat(sessionId, { boot: true, hint: { kind: "personal" } });
          if (found) return found;
          const scope = await chats.findChat?.(sessionId);
          if (!scope) return null;
          return await chats.locateChat(sessionId, { boot: true, hint: scope });
        },
        otherLocalRuntimes: async (parentSessionId) => {
          const chats = deps.crossScopeChats();
          return chats ? await chats.runtimesForParentChildren(parentSessionId) : [];
        },
        rebindRemoteChildren: (from, to) => deps.crossScopeChats()?.rebindRemoteChildrenParent?.(from, to, { kind: "bots" }) ?? 0,
        botsScope: () => {
          const scope = deps.botsScope();
          const boot = scope?.runtimeForDelivery?.bind(scope);
          return scope && boot ? { runtimeForDelivery: boot, laneId: (runtime) => scope.laneId(runtime), hostScout: (botId) => scope.hostScout(botId) } : null;
        },
        logger,
      }, raw);
    } catch (error) {
      if (error instanceof BotAdoptError) throw new BotCallError(error.message, error.code, error.kind === "params" ? "params" : "route");
      throw error;
    }
  };

  /**
   * What this computer holds of a scout whose home is still the computer that
   * moved here (`cloudScoutHandoff.ts`): a project's CTO in its project, any
   * other in the bots scope.
   */
  const openMovedScout = async (botId: BotId): Promise<MovedScoutFiles & { host: "project" | "bots" }> => {
    const project = localProjectOf(botId, registry.get(botId));
    if (!project) {
      const files = await deps.botsScope()?.openMoved?.(botId);
      if (!files) throw new BotCallError(`This computer has no ${BRAND.BOTS_NAME} host.`, "unavailable");
      return { ...files, host: "bots" };
    }
    const memoryDir = path.join(resolveAdeLayout(project.rootPath).adeDir, "cto");
    // Looked at first: opening the project makes the folder. One that is open already has it anyway: the server counted the
    // files that came, and what the account copy has and this folder lacks comes from there (`noteFilesMoved`).
    const arrived = fs.existsSync(memoryDir);
    const host = await localHost(botId, { kind: "local", host: "project", projectId: project.projectId, bot: registry.get(botId) });
    return {
      host: "project",
      runtime: host.runtime,
      chat: host.chat,
      memoryDir: arrived ? memoryDir : null,
      accountCopy: arrived ? host.set.accountCopy : null,
      close: async () => {},
    };
  };

  /**
   * A moved scout's home names this computer now: its services and chat run
   * here, and its account copy says so. `fromHome`: its files didn't come
   * whole, so they are taken from that copy.
   */
  const hostMovedScout = async (botId: BotId, fromHome: CtoAdoptFromHomeHint | null): Promise<void> => {
    const resolution = resolve(botId);
    // It moved on meanwhile, or was deleted: not this computer's to host.
    if (resolution.kind !== "local") return;
    const { set } = await localHost(botId, resolution);
    if (fromHome) await set.accountCopy?.adopt({ fromHome });
    else await set.accountCopy?.save("computer_moved");
  };

  return {
    resolve,
    openMovedScout,
    hostMovedScout,
    /** Reads the texted scout's home again and connects its line, when it is here. */
    refreshTexting: (): void => { texting?.refresh(); },
    chatScope,
    subscribeChat,
    adoptChat,
    call,
    port,
    callInProject,
    attachChatService,
    notifyFromChat,
    textFromChat,
    textingFromChat,
    /** The relay hook this computer's texts wait on, or null. */
    textsHookId: (): string | null => texting?.hookId() ?? null,
    /** When a held outgoing text reply next retries, so a cloud computer stays awake or wakes for it. */
    textingNextWakeAt: (): number | null => texting?.nextWakeAt() ?? null,
    mirrorLegacyAvatar,
    attachBrain,
    ctoInOtherFolder,
    claimCtoFolder,
    importConversation,
    /** Registry reads for `bots.list`: never throws. */
    list: (): BotRegistryParse => registry.read(),
    /** False on a brain with no account settings store (`bots.list` says so instead of an empty list). */
    available: (): boolean => registry.available(),
    subscribe(listener: BotEventListener): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Sends any asks kept for a new cloud computer (registry changes do this on their own). */
    flushDeferred,
    /** A status row's raw key, for diagnostics. */
    statusRowKey: (botId: BotId) => ({ scope: BOT_SETTING_SCOPE, key: botSettingKey("status", botId) }),
    dispose(): void {
      disposed = true;
      stopDeferredFastSync();
      launchStatusCheckedAt.clear();
      warnedMovedPersonStart.clear();
      lastReplyState.clear();
      brainHosts.clear();
      brainMovesPending.clear();
      stopRegistry();
      texting?.dispose();
      stopScreenControl();
      leftComputers.dispose();
      listeners.clear();
      statuses.dispose();
    },
  };
}

/** What a chat service lets the router hear: its scouts' statuses, and its events for texting. */
type ScoutChatEvents = Pick<AgentChatService, "onBotStatusChange"> & Partial<Pick<AgentChatService, "subscribeToEvents">>;

/** What the brain hands every runtime it makes: the scouts' shared pieces (`createAdeRuntime({ scouts })`). */
export type ScoutsLink = {
  registry: BotRegistryStore;
  botHost: BotHostPort;
  aboutYou: AboutYouStoreHandle;
  skillShelf: SkillShelfHandle;
  localDeviceId: () => string | null;
  /** `bots.call` on this brain (the policy applied); for sync. */
  call: (raw: unknown, caller: BotsCallCaller) => Promise<unknown>;
  callInProject: (project: CtoProjectTarget, call: CtoRemoteActionCall) => Promise<unknown>;
  /** Hear a runtime's scouts (status rows and events); returns the stop. */
  attachChatService: (chat: ScoutChatEvents) => () => void;
  mirrorLegacyAvatar: (botId: BotId, state: Pick<AdeRuntime["ctoStateService"], "getIdentity" | "updateIdentity">) => void;
  /** Keeps a scout's model and its `bots.brain.<id>` row the same on its home (`attachBrain`). */
  attachBrain: (botId: BotId, state: Pick<AdeRuntime["ctoStateService"], "getIdentity" | "updateIdentity">) => { noteIdentityChanged: () => void; stop: () => void };
  /** The router's events, for sync's `bots_event`; returns the stop. */
  subscribe: (listener: BotEventListener) => () => void;
  /** Where a scout's chat lives here, as the project id the chat readers know; null when hosted elsewhere. */
  chatTarget: (botId: BotId) => { projectId: string } | null;
  ctoInOtherFolder: (botId: BotId, projectId: string) => { rootPath: string } | null;
  claimCtoFolder: (botId: BotId, projectId: string) => Promise<void>;
  /**
   * The brain's one scouts host for sync. A project that serves the phone and
   * the web hands on this same object, so a scout's screen and tools answer
   * there too.
   */
  syncHost: () => BotsSyncHost | null;
  /** Pulls and imports a moved scout's (or project CTO's) conversation onto this home. */
  importConversation?: (args: {
    botId: BotId;
    chatBotId: BotId | null;
    copy: CtoAccountCopy;
    fromHome?: CtoAdoptFromHomeHint | null;
    laneId?: string | null;
    importIntoChat: BotTranscriptImportSink;
  }) => Promise<CtoConversationImportResult>;
};
