import { noteOutsideAgentWork } from "./adPrice";
import { decodeConnectionRoute, isConnectionRoute, isOpenCodeConnectionModel } from "../../../desktop/src/shared/connectionRoute";
import { hasBoundModelMention } from "../../../desktop/src/shared/connectionRouteCapability";
import { CLOUD_CONNECTION_MISMATCH, cloudConsoleSelection, sameConsoleSelection } from "../../../desktop/src/shared/cloudConnectionRoute";
import type { ConnectionSelection } from "../../../desktop/src/shared/connectionPreferences";
import { runWithConcurrency } from "./concurrency";
import type { GravityEnv } from "./gravity";
import {
  CLOUD_CHAT_MESSAGE_MAX_CHARS,
  CLOUD_CHAT_NOT_RESTORED_ERROR,
  CLOUD_CHAT_MESSAGE_PRUNE_MS,
  CLOUD_CHAT_MESSAGE_TTL_MS,
  CLOUD_CHAT_MESSAGES_LIST_MAX,
  CLOUD_CHAT_MESSAGES_OPEN_PER_ACCOUNT,
  CLOUD_CHAT_MESSAGES_OPEN_PER_CHAT,
  CLOUD_CHAT_MESSAGES_PER_MINUTE,
  CLOUD_COMPUTER_FEATURES_HEADER,
  CLOUD_CONNECTION_FEATURE,
  cloudChatMessageRequiredControlsKept,
  cloudChatMessageSettingsOf,
  cloudChatRowSettingsOf,
  cloudLaneColorOf,
  type CloudChatMessageAddResult,
  type CloudChatMessageAttachment,
  type CloudChatMessageSettings,
  type CloudChatMessageState,
  type CloudChatQueuedMessage,
  type CloudComputerQueuedMessage,
  type CloudLaunchMessage,
  type CloudLaunchRecord,
  type CloudLaunchSignIn,
  type CloudTierId,
  type CloudWakeOutcome,
  type CloudBotAskEnvelope,
  type CloudRemoteWakeEnvelope,
  CLOUD_BOT_COMPUTER_GONE_CODE,
  CLOUD_COMPUTER_SIGNED_OUT_REFUSAL,
} from "./contract";
import { BOT_ASK_MAX_HOPS, isBotId } from "../../../desktop/src/shared/types/bots";
import { BRAND } from "../../../desktop/src/shared/brand";
import { launchOriginOf, ROW_ID, UNREADABLE_REQUEST_MESSAGE, UUID_PATTERN, badRequest, clippedText, fail, json, knowsPricingV3, readJson, shortString } from "./http";
import { addLaunchMessage, cancelLaunchMessageStatement, LAUNCH_MESSAGE_ID, launchMessageOf } from "./launchMessages";
import { noteLaunchComputerUse } from "./launchComputerUse";
import { activeContinueLaunch, adaptSignInForClient, parseAttachments, parseSignIn, recordOf, type LaunchRow, type ParsedLaunchRequest } from "./launches";
import { cloneOriginOf } from "./repositoryAddresses";
import { draftsFull, insertDraft, r2KeyOf } from "./launchFiles";
import { chatWakeFailed, type WakeStage } from "../operationalFailures";
import { isMacRow, LEGACY_SIZE_MESSAGE, askedSize, cloudSizeForTier, isLegacySize, launchSizeFields, sizeOfKey, type CloudSize } from "./plans";
import { macReaches } from "./macSwitch";
import { laneSizeOf } from "./lanesWithoutComputer";
import { openJson, sealJson, userKeys, type UserKeys } from "./seal";
import { COMPUTER_DELETED_CLAIMED_ERROR, handOverQueuedMessagesStatements, LAUNCH_COMPUTER_DELETED, LAUNCH_ENDED_WITH_COMPUTER, LEGACY_LAUNCH_COMPUTER_DELETED, logCloud, namesFeature, ownedComputer, reportCloudFailure, takeRequest, withBotLink, type CloudEnv, type ComputerRow } from "./store";
import { copyRow, openSummary, type CopyRow } from "./chats";
import { cliSessionCopy } from "./sessionCopies";
import { scoutsHomedOn } from "./scoutFacts";
import { sessionDeleted } from "./sessionEditRows";
import { MOVE_HOLDS_MESSAGES_SQL, MOVE_JOB_KIND, moveMessageRouteOf } from "./moves";
import { MAC_TEMPLATE_VERSION, channelTemplate, readUpdateTargets } from "./updates";

/**
 * The person's queue for an existing cloud chat (CONTRACTS 3.1). A send to a
 * sleeping lane is kept here, wakes its computer, and is sent once: the
 * computer claims each message (one conditional write), sends it with
 * `clientSendId = messageId`, and reports it. Closing the tab never loses a
 * message, and the same id from two devices is one message.
 *
 * A refusal (blocked, out of hours, too many awake, deleting) stores
 * nothing, so a message never arrives days later. A chat whose computer is
 * gone is continued by a launch the server starts for the same lane
 * (`continueChat`), which carries the message; its rows here are
 * `via_launch` and read their state from the launch's own message.
 *
 * A send can also go to a saved CLI session (`cloud_session_copies`, kind
 * `cli`): its session id takes the chat id's place, and the computer types
 * the text into the CLI. A shell takes no messages.
 *
 * While a move of the chat's computer to the other kind runs (`moves.ts`),
 * a send is kept here and nothing wakes or takes it (`wake.state:
 * "moving"`): the move stops the old computer's ADE and would cut its turn.
 * The new computer sends it once it has the lane, and a later send to the
 * old address goes on to the new computer (`queueComputerOf`). A move that
 * fails or is cancelled leaves it to the old computer.
 *
 * The text is sealed with the user's key. No text reaches a log line.
 */

const CLAIM_ID = /^[A-Za-z0-9_-]{16,80}$/;
const OPEN_STATES = "('queued', 'sending', 'waiting_for_sign_in')";

/**
 * Required controls (`CloudChatMessageSettings.controlsRequired`) change the
 * chat's access level, and only a computer with `chat_controls` applies them.
 */
const CONTROLS_FEATURE = "chat_controls";
const CONNECTION_UPDATE_NEEDED = "Update DAEX on this computer to verify the selected account or key. The message wasn't sent.";
const REMOTE_WAKE_FEATURE = "remote_wake";
/** It restores a chat it doesn't have into its lane there before the send (`laneTargetOf`). */
const CHAT_RESTORE_FEATURE = "chat_restore";
/** How long after a launch's last change its checkout stage stands in for the lane index, which comes up to 30 s later. */
const LANE_INDEX_LAG_MS = 2 * 60_000;
const REMOTE_WAKE_MAX_BYTES = 32_000;
const REMOTE_WAKE_UPDATE_NEEDED_MESSAGE = "This computer runs an older DAEX that can't accept queued child wakes yet.";
const CONTROLS_NOT_CARRIED_MESSAGE = "DAEX Cloud can't carry the access level you picked with a queued message.";
const CONTROLS_UPDATE_NEEDED_MESSAGE = "This computer runs an older DAEX that can't change a chat's access level while it sleeps.";
const CONTROLS_DRAIN_FAILED_MESSAGE = "This computer's DAEX is too old to change the chat's access level, so the message wasn't sent. Send it again: it goes straight to the computer now.";
const CONTROLS_NEW_COMPUTER_MESSAGE = "This chat continues on a new DAEX Cloud computer, which can't change its access level with a message yet. Send it without changing the access level, then change it once the chat runs there.";
const CONTROLS_MOVING_MESSAGE = "This chat is on its way to a new computer. Send this without changing the access level, then change it once the chat runs there.";

/**
 * Whether the image a continue launch starts from supports a required feature:
 * a computer on that image (a DAEX Cloud Mac: any Mac on the channel, since
 * a Mac updates at each start) said so in its boot report. Unknown is no.
 */
async function launchImageSupports(env: CloudEnv, onMac: boolean, feature: typeof CONTROLS_FEATURE | typeof CLOUD_CONNECTION_FEATURE): Promise<boolean> {
  if (onMac) {
    // A Mac takes the beta feed's DAEX at each start: the newest beta Mac start says what a new one runs now
    // (a feed rolled back shows from its next Mac start on).
    const newest = await env.DB.prepare(`
      select ade_features from cloud_computers
      where template_version = ? and channel = 'beta' and ade_version_at is not null
      order by ade_version_at desc limit 1
    `).bind(MAC_TEMPLATE_VERSION).first<{ ade_features: string | null }>();
    return namesFeature(newest?.ade_features ?? null, feature);
  }
  // A Linux image holds its DAEX (an update moves a computer to another image): any computer on the beta image that
  // reported the feature from that image speaks for it. A continue launch is made on the beta channel
  // (`sendThroughLaunch`). An update moves `template_version` before the new image boots, so a report older than the
  // computer's last update start came from the image it left, and a deferred update's image has sent none.
  const template = channelTemplate(await readUpdateTargets(env), "beta");
  if (!template) return false;
  const known = await env.DB.prepare(`
    select 1 as known from cloud_computers
    where template_version = ? and instr(',' || coalesce(ade_features, '') || ',', ?) > 0
      and ade_version_at is not null and (update_started_at is null or ade_version_at > update_started_at)
      and coalesce(update_state, '') <> 'deferred'
    limit 1
  `).bind(template, `,${feature},`).first<{ known: number }>();
  return known != null;
}

const notFound = () => fail("not_found", "That saved chat doesn't exist.", 404);
const messageNotFound = () => fail("not_found", "DAEX Cloud has no such message.", 404);
const unavailable = () => fail("unavailable", "Saved chats aren't available right now. Try again soon.", 503);

export type ChatMessageRow = {
  user_id: string;
  machine_key: string;
  chat_id: string;
  message_id: string;
  instance_id: string | null;
  launch_id: string | null;
  via_launch: number;
  seq: number;
  body_sealed: string;
  provider: string | null;
  model_id: string | null;
  state: CloudChatMessageState;
  claim_id: string | null;
  claimed_at: number | null;
  sign_in_json: string | null;
  session_id: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
};

const bodyAad = (row: Pick<ChatMessageRow, "user_id" | "message_id">): string =>
  // The machine key and chat id are left out on purpose: a chat move re-keys the row, and the body must still open.
  `ade.cloud.chat.message.v1\0${row.user_id}\0${row.message_id}`;

/**
 * The sealed body: the text, its files, the chat settings picked with it, and a bot ask's envelope (`origin: "bot"`).
 * Only the chat's computer reads the settings and the envelope.
 */
type MessageBody = {
  connectionPresetId?: string;
  openCodeSelection?: ConnectionSelection;
  connectionKeyVersion?: string;
  text: string;
  attachments: CloudChatMessageAttachment[];
  settings: CloudChatMessageSettings | null;
  botAsk?: CloudBotAskEnvelope | null;
  remoteWake?: CloudRemoteWakeEnvelope | null;
};

const boundedId = (value: unknown, max = 200): string | null =>
  typeof value === "string" && value.length > 0 && value.length <= max && /^[A-Za-z0-9._:@/-]+$/.test(value) ? value : null;

/**
 * A bot ask's envelope (`CloudBotAskEnvelope`), read strictly: ids of known
 * shapes and bounded lengths, or null. Who asked is the app's word; the
 * server checks only the shape, the hops and the daily count.
 */
export function parseBotAsk(raw: unknown): CloudBotAskEnvelope | null {
  const record = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
  if (!record || !isBotId(record.botId)) return null;
  const requestId = boundedId(record.requestId, 160);
  const hops = typeof record.hops === "number" && Number.isInteger(record.hops) && record.hops >= 0 && record.hops <= 100 ? record.hops : null;
  const from = record.from && typeof record.from === "object" && !Array.isArray(record.from) ? record.from as Record<string, unknown> : null;
  if (!requestId || hops == null || !from) return null;
  if (from.kind !== "chat" && from.kind !== "bot" && from.kind !== "cli") return null;
  const machineKey = boundedId(from.machineKey);
  const sessionId = from.sessionId == null ? null : boundedId(from.sessionId);
  if (!machineKey || (from.sessionId != null && !sessionId)) return null;
  if (from.botId != null && !isBotId(from.botId)) return null;
  const title = from.title == null ? null : shortString(from.title, 200);
  let replyTo: CloudBotAskEnvelope["replyTo"] = null;
  if (record.replyTo != null) {
    const reply = typeof record.replyTo === "object" && !Array.isArray(record.replyTo) ? record.replyTo as Record<string, unknown> : null;
    const replyMachine = boundedId(reply?.machineKey);
    const replySession = boundedId(reply?.sessionId);
    const wakeToken = boundedId(reply?.wakeToken, 500);
    if (!replyMachine || !replySession || !wakeToken) return null;
    replyTo = { machineKey: replyMachine, sessionId: replySession, wakeToken };
  }
  return {
    botId: record.botId,
    requestId,
    hops,
    from: { kind: from.kind, sessionId, machineKey, ...(typeof from.botId === "string" ? { botId: from.botId } : {}), ...(title ? { title } : {}) },
    replyTo,
  };
}

const REMOTE_WAKE_STATUSES = new Set(["completed", "failed", "stopped"]);

/**
 * A remote child/scout completion wake (`CloudRemoteWakeEnvelope`), validated
 * strictly for shape and bounded size. The receiving computer verifies
 * `wakeToken` and parses `wake` through `readExternalParentWake`.
 */
export function parseRemoteWake(raw: unknown): CloudRemoteWakeEnvelope | null {
  const record = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
  if (!record) return null;
  const parentChatSessionId = boundedId(record.parentChatSessionId, 200);
  const wakeToken = boundedId(record.wakeToken, 500);
  const wake = record.wake && typeof record.wake === "object" && !Array.isArray(record.wake)
    ? record.wake as Record<string, unknown>
    : null;
  if (!parentChatSessionId || !wakeToken || !wake) return null;
  const childSessionId = typeof wake.childSessionId === "string" ? wake.childSessionId.trim() : "";
  const completion = wake.spawnCompletion && typeof wake.spawnCompletion === "object" && !Array.isArray(wake.spawnCompletion)
    ? wake.spawnCompletion as Record<string, unknown>
    : null;
  if (!childSessionId || childSessionId.length > 200) return null;
  // Peers, quiet deliveries, and "awaiting_user" notices never wake a resting cloud parent.
  if (wake.spawnKind !== "subagent") return null;
  if (wake.routeQuietly === true || wake.notice === "awaiting_user") return null;
  if (typeof wake.resultStatus !== "string" || !REMOTE_WAKE_STATUSES.has(wake.resultStatus)) return null;
  if (!completion || completion.childSessionId !== childSessionId) return null;
  try {
    if (JSON.stringify(wake).length > REMOTE_WAKE_MAX_BYTES) return null;
  } catch {
    return null;
  }
  return { parentChatSessionId, wakeToken, wake };
}

async function openBody(keys: UserKeys, row: ChatMessageRow): Promise<MessageBody> {
  const value = await openJson(keys, bodyAad(row), row.body_sealed);
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  if (!record) logCloud("cloud.chat_message_unreadable", { userId: row.user_id, messageId: row.message_id });
  return {
    text: typeof record?.text === "string" ? record.text : "",
    attachments: Array.isArray(record?.attachments) ? record.attachments as CloudChatMessageAttachment[] : [],
    settings: cloudChatMessageSettingsOf(record?.settings),
    ...(typeof record?.connectionPresetId === "string" ? { connectionPresetId: record.connectionPresetId } : {}),
    ...(typeof record?.connectionKeyVersion === "string" ? { connectionKeyVersion: record.connectionKeyVersion } : {}),
    ...(record?.openCodeSelection !== undefined ? {
      openCodeSelection: cloudConsoleSelection(record.openCodeSelection, record.connectionKeyVersion, row.model_id ?? ""),
    } : {}),
    botAsk: record?.origin === "bot" ? parseBotAsk(record.botAsk) : null,
    remoteWake: record?.origin === "wake" ? parseRemoteWake(record.remoteWake) : null,
  };
}

function signInOf(row: ChatMessageRow): CloudLaunchSignIn | null {
  if (!row.sign_in_json) return null;
  try {
    return JSON.parse(row.sign_in_json) as CloudLaunchSignIn;
  } catch {
    return null;
  }
}

/**
 * A new chat's launch got its chat (the computer reported its session id).
 * The messages the person queued on the launch after the first one join
 * that chat's queue as rows the launch carries (`via_launch`), so the chat
 * shows where each one is, a failed one too, after the launch's own page is
 * gone. They read their state from the launch's messages and the computer
 * never claims them (it sends the launch's own). A continue launch's rows
 * exist already. The same message again changes nothing.
 */
export async function carryLaunchMessagesToChat(env: CloudEnv, launch: LaunchRow, sessionId: string, now: number): Promise<void> {
  if (launch.continue_chat_id || !launch.instance_id) return;
  // Only the ones not carried yet: each report of the chat, and the computer's key arriving, try again.
  const messages = (await env.DB.prepare(`
    select lm.message_id, lm.text, lm.provider, lm.model_id from cloud_launch_messages lm
    where lm.launch_id = ? and lm.seq > 1
      and not exists (select 1 from cloud_chat_messages m where m.launch_id = lm.launch_id and m.message_id = lm.message_id and m.via_launch = 1)
    order by lm.seq
  `).bind(launch.launch_id).all<{ message_id: string; text: string; provider: string | null; model_id: string | null }>()).results ?? [];
  if (messages.length === 0) return;
  const computer = await env.DB.prepare("select machine_key from cloud_computers where instance_id = ? and user_id = ?")
    .bind(launch.instance_id, launch.user_id).first<{ machine_key: string | null }>();
  const keys = await userKeys(env, launch.user_id, now);
  if (!computer?.machine_key || !keys) {
    logCloud("cloud.launch_messages_not_carried", { userId: launch.user_id, launchId: launch.launch_id, reason: keys ? "no_machine_key" : "no_keys" });
    return;
  }
  const chat = { machine_key: computer.machine_key, chat_id: sessionId };
  for (const message of messages) {
    await insertRow(env, keys, launch.user_id, chat, {
      messageId: message.message_id,
      text: message.text,
      attachments: [],
      provider: message.provider,
      modelId: message.model_id,
      settings: null,
    }, { instanceId: null, launchId: launch.launch_id, viaLaunch: true }, now);
  }
  logCloud("cloud.launch_messages_carried", { userId: launch.user_id, launchId: launch.launch_id, count: messages.length });
}

/**
 * A computer's machine key arrived (it writes it after the launch's path):
 * its chat launch's follow-ups that waited for the key join the chat now.
 * Never fails its caller; it logs.
 */
export async function carryLaunchMessagesForComputer(env: CloudEnv, instanceId: string, now: number): Promise<void> {
  try {
    const launch = await env.DB.prepare(`
      select * from cloud_launches where instance_id = ? and kind in ('chat', 'lane') and session_id is not null and continue_chat_id is null
      order by created_at desc limit 1
    `).bind(instanceId).first<LaunchRow>();
    if (launch?.session_id) await carryLaunchMessagesToChat(env, launch, launch.session_id, now);
  } catch (error) {
    reportCloudFailure("cloud.launch_messages_carry_failed", { instanceId, error: error instanceof Error ? error.name : "unknown" });
  }
}

/** The sentences of a message a continue launch never sent; the launch's own sentence comes first when it has one. */
const LAUNCH_CANCELLED_SENTENCE = "The new computer for this chat was cancelled, so this message wasn't sent. Send it again.";
const LAUNCH_FAILED_SENTENCE = "The new computer for this chat didn't start, so this message wasn't sent. Send it again.";

/** A launch message's state as a queued chat message's. */
function stateFromLaunch(message: CloudLaunchMessage): CloudChatMessageState {
  if (message.state === "failed" && message.error === "Cancelled.") return "cancelled";
  return message.state;
}

async function messageOf(env: CloudEnv, keys: UserKeys, row: ChatMessageRow, client: Pick<ChatMessageDeps, "codexTerminal" | "antigravityRemote">, opened?: MessageBody): Promise<CloudChatQueuedMessage> {
  const body = opened ?? await openBody(keys, row);
  let state = row.state;
  let error = row.error;
  let signIn = signInOf(row);
  if (row.via_launch && row.launch_id) {
    // A launch carries it: its own message row is the truth, and the launch's sign-in wait is this message's.
    const carried = await launchMessageOf(env, row.launch_id, row.message_id);
    if (carried) {
      state = stateFromLaunch(carried);
      error = carried.error;
    }
    if (state === "queued" || state === "sending" || state === "waiting_for_sign_in") {
      const launch = await env.DB.prepare("select * from cloud_launches where launch_id = ?").bind(row.launch_id).first<LaunchRow>();
      const record = launch ? recordOf(launch, Date.now()) : null;
      if (!launch || !record) {
        // The launch record is gone (it expired): the message was never sent.
        state = "failed";
        error = error ?? LAUNCH_FAILED_SENTENCE;
      } else if (record.state === "failed" || record.state === "cancelled") {
        // The launch failed, timed out or was cancelled: say so in the chat, never a message that waits forever.
        state = "failed";
        error = record.computerDeleted ? COMPUTER_DELETED_CLAIMED_ERROR
          : record.state === "cancelled" ? LAUNCH_CANCELLED_SENTENCE : record.error ?? LAUNCH_FAILED_SENTENCE;
      } else if (launch.state === "waiting_for_sign_in" && launch.sign_in_json) {
        state = "waiting_for_sign_in";
        signIn = signInOf({ ...row, sign_in_json: launch.sign_in_json });
      }
    }
  }
  return {
    messageId: row.message_id,
    machineKey: row.machine_key,
    chatId: row.chat_id,
    seq: row.seq,
    state,
    text: body.text,
    attachments: body.attachments,
    provider: row.provider,
    modelId: row.model_id,
    signIn: signIn && adaptSignInForClient(signIn, client),
    error,
    launchId: row.launch_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function readRow(env: CloudEnv, userId: string, machineKey: string, chatId: string, messageId: string): Promise<ChatMessageRow | null> {
  return await env.DB.prepare("select * from cloud_chat_messages where user_id = ? and machine_key = ? and chat_id = ? and message_id = ?")
    .bind(userId, machineKey, chatId, messageId).first<ChatMessageRow>();
}

/* ---- What the router gives this module ---- */

/** What a send does to a live computer, from the routes that own wakes (`routes.ts`). */
export type ChatWake = {
  /**
   * Runs every check a start runs (block, outside agents on the free plan,
   * credits for the computer's size, an update in progress, an image too old to
   * drain, a past-due computer, the awake cap, the idle cleanup's claim), and
   * records the use. A response when the send must not be stored; else what
   * the wake will be. Nothing wakes yet.
   */
  check: (computer: ComputerRow, asker: { outsideAgent: boolean; message?: { chatId: string; messageId: string } }) => Promise<Response | { state: "awake" | "waking" }>;
  /**
   * A send a move holds: nothing wakes this computer and the new one sends
   * it. Only the plan's refusals run (the account's block, outside agents on
   * the free plan, credits for `landsOn`, the size the move makes, as the
   * move's own start checked them; the computer's size when null); the wake's
   * checks (an update in progress, the queue feature, past due, the awake
   * cap, the idle cleanup's claim) are about a wake that never happens. A
   * response when the send must not be stored, else null.
   */
  heldCheck: (computer: ComputerRow, asker: { outsideAgent: boolean }, landsOn: CloudSize | null) => Promise<Response | null>;
  /** After the row is stored: wakes it when asleep, then asks it to drain. Runs after the answer. */
  wakeAndDrain: (computer: ComputerRow, at: (stage: WakeStage) => void, options?: { humanActivity?: boolean }) => Promise<void>;
  /** A launch that continues the chat on a new computer (`startServerLaunch` with the router's deps). */
  startLaunch: (parsed: ParsedLaunchRequest) => Promise<Response>;
  /** The launch's own cancel (`cancelServerLaunch`): a cancel of the message that started it. */
  cancelLaunch: (launchId: string) => Promise<Response>;
};

async function wakeQueued(wake: ChatWake, computer: ComputerRow, userId: string, operation: "message" | "remote_wake", humanActivity: boolean): Promise<void> {
  let stage: WakeStage = "note_use";
  try {
    await wake.wakeAndDrain(computer, next => { stage = next; }, { humanActivity });
  } catch (error) {
    const detail = chatWakeFailed(operation, stage, isMacRow(computer) ? "mac" : "linux", error);
    logCloud("cloud.chat_message_wake_failed", { userId, instanceId: computer.instance_id, error: error instanceof Error ? error.message : "unknown", ...detail });
  }
}

export type ChatMessageDeps = {
  now: number;
  waitUntil?: (promise: Promise<unknown>) => void;
  wake: ChatWake | null;
  /** The client draws Codex's private terminal sign-in (`CLOUD_LAUNCH_CODEX_TERMINAL_QUERY`). */
  codexTerminal: boolean;
  antigravityRemote: boolean;
};

/* ---- Person routes: /cloud/chats/:m/:c/messages[/:msg] ---- */

/** The facts a continue launch needs, from the target's sealed summary. */
type TargetFacts = {
  presetId?: string | null;
  openCodeSelection?: ConnectionSelection;
  connectionKeyVersion?: string;
  requiresLocalKey?: true;
  provider: string | null;
  model: string | null;
  laneName: string | null;
  projectId: string | null;
  laneColor: string | null;
};

/** What a send goes to: a saved chat, or a saved CLI session (its session id in `chat_id`). */
type QueueTarget = Pick<CopyRow, "machine_key" | "chat_id" | "instance_id" | "project_key" | "lane_id"> & {
  kind: "chat" | "cli";
  /** The last activity its saved copy knows of. */
  last_activity_at?: number | null;
  /** A chat with no saved copy yet, on a computer a move took (`movedChatTarget`): the insert has no copy to find. */
  bare?: true;
  facts: (keys: UserKeys) => Promise<TargetFacts>;
};

const textOf = (record: Record<string, unknown> | null | undefined, key: string): string | null =>
  typeof record?.[key] === "string" && record[key] ? record[key] as string : null;

/** The agent of a CLI tool type (`LAUNCH_PROFILE_TOOL_TYPES`): A shell has none. */
function cliProviderOf(toolType: string | null): string | null {
  const provider = toolType?.trim().toLowerCase().replace(/-(cli|orchestrated|chat)$/, "") ?? "";
  return provider && provider !== "shell" && provider !== "cursor" && /^[a-z][a-z0-9_-]{0,39}$/.test(provider) ? provider : null;
}

function chatTarget(chat: CopyRow): QueueTarget {
  return {
    kind: "chat",
    machine_key: chat.machine_key,
    chat_id: chat.chat_id,
    instance_id: chat.instance_id,
    project_key: chat.project_key,
    lane_id: chat.lane_id,
    last_activity_at: chat.last_activity_at,
    facts: async (keys) => {
      const summary = await openSummary(keys, chat) as Record<string, unknown> | null;
      const settings = cloudChatRowSettingsOf(summary?.settings, summary);
      return {
        presetId: settings?.presetId,
        openCodeSelection: settings?.openCodeSelection,
        connectionKeyVersion: settings?.connectionKeyVersion,
        requiresLocalKey: settings?.requiresLocalKey,
        provider: textOf(summary, "provider"),
        model: settings?.connectionKeyVersion ? settings.modelId ?? textOf(summary, "model") : textOf(summary, "model"),
        laneName: textOf(summary, "laneName"),
        projectId: textOf(summary, "projectId"),
        laneColor: cloudLaneColorOf(summary?.laneColor),
      };
    },
  };
}

/**
 * The target a send names: the saved chat, or the row a fork restore moved
 * it to (an older client still names the old machine key), or a saved CLI
 * session with that id, or a chat with no saved copy on a computer a move
 * took (`movedChatTarget`) or a scout launch made (`scoutChatTarget`).
 */
async function resolveTarget(env: CloudEnv, userId: string, machineKey: string, chatId: string): Promise<QueueTarget | null> {
  // Deleted, and its computer has yet to do it: a message would run it again.
  if (await sessionDeleted(env, userId, chatId)) return null;
  const direct = await copyRow(env, userId, machineKey, chatId);
  if (direct) return chatTarget(direct);
  const moved = await env.DB.prepare(`
    select * from cloud_chat_copies where user_id = ? and forked_from_machine_key = ? and forked_from_chat_id = ? and chat_id = ?
    order by updated_at desc limit 1
  `).bind(userId, machineKey, chatId, chatId).first<CopyRow>();
  if (moved) return chatTarget(moved);
  // A CLI a new computer continued moved to that computer's key (`POST
  // /cloud/sessions/:m/:s/move`): a send to the old address finds it by its id.
  const cli = await env.DB.prepare(`
    select machine_key, session_id, instance_id, project_key, lane_id from cloud_session_copies
    where user_id = ? and session_id = ? and kind = 'cli'
    order by case when machine_key = ? then 0 else 1 end, updated_at desc limit 1
  `).bind(userId, chatId, machineKey)
    .first<{ machine_key: string; session_id: string; instance_id: string | null; project_key: string | null; lane_id: string | null }>();
  if (!cli) return await movedChatTarget(env, userId, machineKey, chatId) ?? await scoutChatTarget(env, userId, machineKey, chatId);
  return {
    kind: "cli",
    machine_key: cli.machine_key,
    chat_id: cli.session_id,
    instance_id: cli.instance_id,
    project_key: cli.project_key,
    lane_id: cli.lane_id,
    facts: async (keys) => {
      const copy = await cliSessionCopy(env, keys, userId, cli.machine_key, cli.session_id);
      return {
        presetId: copy?.cliRoute?.presetId,
        openCodeSelection: copy?.cliRoute?.openCodeSelection,
        connectionKeyVersion: copy?.cliRoute?.connectionKeyVersion,
        requiresLocalKey: copy?.cliRoute?.requiresLocalKey,
        provider: cliProviderOf(copy?.toolType ?? null),
        model: copy?.cliRoute?.model ?? null,
        laneName: copy?.laneName ?? null,
        projectId: copy?.projectId ?? null,
        laneColor: copy?.laneColor ?? null,
      };
    },
  };
}

/** The live computer that holds a saved chat now: the one with its machine key, else the one that saved it. */
async function liveComputerOf(env: CloudEnv, userId: string, chat: QueueTarget): Promise<ComputerRow | null> {
  const byKey = await env.DB.prepare(`
    select * from cloud_computers where user_id = ? and lower(machine_key) = lower(?) and deleted_at is null and mac_delete_after_save_at is null order by created_at desc limit 1
  `).bind(userId, chat.machine_key).first<ComputerRow>();
  if (byKey) return byKey;
  if (!chat.instance_id) return null;
  // A computer whose launch delete waits (a Mac's save, an owed delete) is gone for the person, as the saved chats
  // say (`savedChatComputers`): a message never wakes it.
  return await env.DB.prepare("select * from cloud_computers where user_id = ? and instance_id = ? and deleted_at is null and mac_delete_after_save_at is null")
    .bind(userId, chat.instance_id).first<ComputerRow>();
}

/**
 * A chat with no saved copy yet on a computer a move took or takes (the
 * move's save writes the copy while it makes the new computer, and a busy
 * chat may never have rested before): a send still has a place by the old
 * computer's address for as long as the move's record lasts. The computer
 * finds the chat by its id. A shell's id stays refused.
 */
async function movedChatTarget(env: CloudEnv, userId: string, machineKey: string, chatId: string): Promise<QueueTarget | null> {
  const move = await env.DB.prepare(`
    select j.source_machine_key, j.source_instance_id, c.lane_id from cloud_jobs j
      left join cloud_computers c on c.instance_id = j.source_instance_id
    where j.user_id = ? and j.kind = ? and lower(j.source_machine_key) = lower(?)
      and not exists (select 1 from cloud_session_copies s where s.user_id = ? and s.session_id = ?)
    order by j.created_at desc limit 1
  `).bind(userId, MOVE_JOB_KIND, machineKey, userId, chatId)
    .first<{ source_machine_key: string | null; source_instance_id: string | null; lane_id: string | null }>();
  if (!move?.source_machine_key) return null;
  return {
    kind: "chat",
    bare: true,
    // The key as the account stored it: every later read matches it exactly.
    machine_key: move.source_machine_key,
    chat_id: chatId,
    instance_id: move.source_instance_id,
    project_key: null,
    lane_id: move.lane_id,
    facts: async () => ({ provider: null, model: null, laneName: null, projectId: null, laneColor: null }),
  };
}

/**
 * A scout's chat with no saved copy yet, on the live computer a scout launch
 * made (`cloud_bot_computers.launched`): a new scout's chat has had no turn,
 * so nothing is saved until its first message, which the person's computer
 * keeps for it and sends here (`queuePersonStart`). The computer finds the
 * chat by its id. A person's general computer (a CTO home) is never one,
 * and a saved shell's id stays refused, as in `movedChatTarget`.
 */
async function scoutChatTarget(env: CloudEnv, userId: string, machineKey: string, chatId: string): Promise<QueueTarget | null> {
  const computer = await env.DB.prepare(`
    select c.machine_key, c.instance_id from cloud_computers c
      join cloud_bot_computers b on b.instance_id = c.instance_id and b.user_id = c.user_id and b.launched = 1 and b.unlinked_at is null
    where c.user_id = ? and lower(c.machine_key) = lower(?) and c.deleted_at is null and c.mac_delete_after_save_at is null
      and not exists (select 1 from cloud_session_copies s where s.user_id = ? and s.session_id = ?)
    order by c.created_at desc limit 1
  `).bind(userId, machineKey, userId, chatId).first<{ machine_key: string; instance_id: string }>();
  if (!computer) return null;
  return {
    kind: "chat",
    bare: true,
    machine_key: computer.machine_key,
    chat_id: chatId,
    instance_id: computer.instance_id,
    project_key: null,
    lane_id: null,
    facts: async () => ({ provider: null, model: null, laneName: null, projectId: null, laneColor: null }),
  };
}

/**
 * Whether this account had a launched scout computer with `machineKey` (or
 * `instanceId`) that is now deleted, with no live computer holding that key.
 * Scoped to `userId` so foreign machine keys still answer 404.
 */
async function deletedScoutComputerFor(
  env: CloudEnv,
  userId: string,
  machineKey: string,
  instanceId: string | null,
): Promise<boolean> {
  const row = await env.DB.prepare(`
    select 1 as gone from cloud_bot_computers b
    join cloud_computers c on c.instance_id = b.instance_id and c.user_id = b.user_id
    where b.user_id = ? and b.launched = 1 and b.unlinked_at is null
      and (c.deleted_at is not null or c.mac_delete_after_save_at is not null)
      and (lower(c.machine_key) = lower(?) or (? is not null and c.instance_id = ?))
      and not exists (
        select 1 from cloud_computers live
        where live.user_id = ? and lower(live.machine_key) = lower(?)
          and live.deleted_at is null and live.mac_delete_after_save_at is null
      )
    limit 1
  `).bind(userId, machineKey, instanceId, instanceId, userId, machineKey).first<{ gone: number }>();
  return row != null;
}

const botComputerGone = (isBotAsk: boolean): Response => fail(
  CLOUD_BOT_COMPUTER_GONE_CODE,
  isBotAsk
    ? `This ${BRAND.BOT_NOUN}'s ${BRAND.CLOUD_NAME} computer isn't there. Start it, then ask again.`
    : `This ${BRAND.BOT_NOUN}'s ${BRAND.CLOUD_NAME} computer isn't there. Send your message again to start a new one.`,
  409,
);

/**
 * Whether the asked scout lives on this computer: as the scout it was made
 * for, or as another whose home names it (one a person made on that computer
 * or moved onto it). `unknown` when the account's scouts can't be read, or a
 * move holds the computer and may have written the home for the new one
 * already (`maybeElsewhere`, also when the other computer couldn't be asked
 * about). The asker reads "gone" as a reason to clear the scout's home and
 * start another computer, so that is only said when it is known.
 */
async function scoutLivesOn(env: CloudEnv, userId: string, computer: ComputerRow, botId: string, maybeElsewhere: boolean): Promise<boolean | "unknown"> {
  if (computer.bot_id === botId) return true;
  try {
    const homed = await scoutsHomedOn(env, userId, { instanceId: computer.instance_id, machineKey: computer.machine_key });
    return homed?.includes(botId) || (maybeElsewhere ? "unknown" : false);
  } catch {
    return "unknown";
  }
}

/** A move from a computer a move made, and so on: the queue follows at most this many. */
const MOVE_HOPS = 4;

/**
 * The live computer a message to this chat goes to, and whether a move of
 * it holds the message (`moveMessageRouteOf`): held from the move's making
 * until the new computer has the lane (or an undo knows who has it), then (and after the move, also when
 * the old computer is gone) on to the new computer. Null with no computer:
 * the chat's computer is gone.
 *
 * A Scout that came to the old computer during the move, and couldn't come
 * along, stays there with it. An agent's ask names its Scout (`botId`), whose
 * home decides (`unread` when the account didn't say whether it is that one).
 * A person's message names only the chat: one with no saved
 * copy, or with work in it since the move ended, is the old computer's own,
 * as the move saved each chat that it took along.
 */
async function queueComputerOf(
  env: CloudEnv,
  userId: string,
  chat: QueueTarget,
  botId: string | null = null,
): Promise<{ computer: ComputerRow | null; held: boolean; landsOn: CloudSize | null; unread?: boolean }> {
  let unread = false;
  let computer = await liveComputerOf(env, userId, chat);
  let from: { instanceId: string | null; machineKey: string | null } = {
    instanceId: computer?.instance_id ?? chat.instance_id,
    machineKey: computer?.machine_key ?? chat.machine_key,
  };
  for (let hop = 0; hop < MOVE_HOPS; hop += 1) {
    const route = await moveMessageRouteOf(env, userId, from);
    if (route?.kind === "held") return { computer, held: true, landsOn: route.size };
    if (route?.kind !== "moved") break;
    if (computer && route.source && botId) {
      const homed = await scoutsHomedOn(env, userId, { instanceId: computer.instance_id, machineKey: computer.machine_key }).catch(() => "unread" as const);
      if (homed === "unread") unread = true;
      // While the move goes on, the new computer may still take it over.
      else if (homed?.includes(botId)) return route.source.ended ? { computer, held: false, landsOn: null } : { computer: null, held: true, landsOn: null };
    }
    const stayedAt = route.source?.scoutsStayedAt;
    if (!botId && stayedAt != null && (chat.bare || (chat.last_activity_at ?? 0) > stayedAt)) break;
    const target = await ownedComputer(env, userId, route.targetInstanceId);
    if (!target) break;
    computer = target;
    from = { instanceId: target.instance_id, machineKey: target.machine_key };
  }
  return { computer, held: false, landsOn: null, unread };
}

/**
 * The live computer that already holds the lane of a chat whose own computer
 * is gone: a cancelled continue whose computer the person used keeps it, and a
 * second computer for the lane would split its work. The message goes there,
 * and that computer restores the chat first. Only one that says it can
 * (`chat_restore`) and that has the lane: its own lane index names it, or its
 * launch still makes it (the message waits there for it), or reported the
 * checkout done moments ago (`LANE_INDEX_LAG_MS`). Later
 * only the index counts: a lane deleted there leaves it, but never the
 * computer's row or its launch's stages. Otherwise null, and a launch makes a new computer (`sendThroughLaunch`).
 * Never while a launch continues this chat (it takes the message), never a
 * CLI, never a computer where a message of this chat already failed (it would
 * fail there each time: the next one gets a new computer), and never a scout's computer, which has one chat. The answer is the
 * address to route by: that computer's, so a move of it holds the message too.
 */
async function laneTargetOf(env: CloudEnv, userId: string, chat: QueueTarget, now: number): Promise<QueueTarget | null> {
  if (!chat.lane_id || chat.kind !== "chat" || chat.bare) return null;
  const found = await env.DB.prepare(`
    select c.* from cloud_computers c
    where c.user_id = ? and c.lane_id = ? and c.deleted_at is null and c.mac_delete_after_save_at is null
      and not exists (select 1 from cloud_bot_computers b where b.instance_id = c.instance_id and b.launched = 1 and b.unlinked_at is null)
      and not exists (select 1 from cloud_chat_messages m where m.instance_id = c.instance_id and m.state = 'failed' and m.user_id = c.user_id and m.chat_id = ?)
      and (
        exists (select 1 from account_lane_index i where i.user_id = c.user_id and i.machine_key = c.machine_key and i.lane_id = c.lane_id)
        or exists (
          select 1 from cloud_launches l
          where l.user_id = c.user_id and l.instance_id = c.instance_id and l.lane_id = c.lane_id and (
            l.state not in ('failed', 'cancelled', 'done')
            or (l.updated_at > ? and exists (
              select 1 from json_each(case when json_valid(l.stages_json) then l.stages_json else '[]' end) s
              where json_extract(s.value, '$.id') = 'checkout' and json_extract(s.value, '$.status') in ('done', 'warning')
            ))
          )
        )
      )
    order by c.created_at desc
  `).bind(userId, chat.lane_id, chat.chat_id, now - LANE_INDEX_LAG_MS).all<ComputerRow>();
  const holder = (found.results ?? []).find((computer) => namesFeature(computer.ade_features, CHAT_RESTORE_FEATURE));
  if (!holder || await activeContinueLaunch(env, userId, chat.lane_id, chat.chat_id)) return null;
  if (await deletedScoutComputerFor(env, userId, chat.machine_key, chat.instance_id)) return null;
  return { ...chat, machine_key: holder.machine_key ?? chat.machine_key, instance_id: holder.instance_id };
}

/**
 * Whether the chat's saved copy is filed under a computer that could not
 * restore the chat (its restore moves the copy first): the chat is not there,
 * so for a message its computer is gone. Its newest settled message says so,
 * unless the chat's saved copy changed there since: then it came back after
 * all (a restore can move the copy and save nothing new). Settling the chat
 * changes the copy too: at most one more send fails there then.
 */
async function notRestoredOn(env: CloudEnv, userId: string, chatId: string, instanceId: string): Promise<boolean> {
  const last = await env.DB.prepare(`
    select error, exists (
      select 1 from cloud_chat_copies c where c.user_id = m.user_id and c.chat_id = m.chat_id and c.instance_id = m.instance_id and c.updated_at > m.updated_at
    ) as came_back
    from cloud_chat_messages m where instance_id = ? and state in ('delivered', 'failed') and user_id = ? and chat_id = ?
    order by updated_at desc limit 1
  `).bind(instanceId, userId, chatId).first<{ error: string | null; came_back: number }>();
  return last?.error === CLOUD_CHAT_NOT_RESTORED_ERROR && !last.came_back;
}

export async function routeChatMessages(
  request: Request,
  env: CloudEnv,
  userId: string,
  machineKey: string,
  chatId: string,
  rest: string[],
  deps: ChatMessageDeps,
): Promise<Response> {
  if (rest.length === 0) {
    if (request.method === "GET") return await handleList(env, userId, machineKey, chatId, deps);
    if (request.method === "POST") return await handleSend(request, env, userId, machineKey, chatId, deps);
    return notFound();
  }
  if (rest.length === 1 && rest[0] === "wake") {
    if (request.method === "POST") return await handleSendWake(request, env, userId, machineKey, chatId, deps);
    return notFound();
  }
  const messageId = rest[0]!;
  if (rest.length !== 1 || !LAUNCH_MESSAGE_ID.test(messageId)) return notFound();
  if (request.method === "DELETE") return await handleCancel(env, userId, machineKey, chatId, messageId, deps);
  return notFound();
}

async function handleList(env: CloudEnv, userId: string, machineKey: string, chatId: string, deps: ChatMessageDeps): Promise<Response> {
  const { now } = deps;
  const chat = await resolveTarget(env, userId, machineKey, chatId);
  if (!chat) return notFound();
  const keys = await userKeys(env, userId, now);
  if (!keys) return unavailable();
  // Every open message, then the newest final ones, in send order.
  const rows = (await env.DB.prepare(`
    select * from (
      select * from cloud_chat_messages where user_id = ? and machine_key = ? and chat_id = ?
      order by case when state in ${OPEN_STATES} then 0 else 1 end, seq desc limit ?
    ) order by seq
  `).bind(userId, chat.machine_key, chat.chat_id, CLOUD_CHAT_MESSAGES_LIST_MAX).all<ChatMessageRow>()).results ?? [];
  const visible: CloudChatQueuedMessage[] = [];
  for (const row of rows) {
    const body = await openBody(keys, row);
    // Internal remote child wakes are drained by the computer and never shown as user chat bubbles.
    if (body.remoteWake) continue;
    visible.push(await messageOf(env, keys, row, deps, body));
  }
  return json({ messages: visible });
}

function parseChatAttachments(value: unknown): CloudChatMessageAttachment[] | string {
  if (value == null) return [];
  if (!Array.isArray(value)) return "A file on this message can't be read.";
  const base = parseAttachments(value);
  if (typeof base === "string") return base;
  const out: CloudChatMessageAttachment[] = [];
  for (const [index, entry] of base.entries()) {
    const raw = (value[index] ?? {}) as Record<string, unknown>;
    const launchId = typeof raw.launchId === "string" ? raw.launchId.trim().toLowerCase() : "";
    if (!UUID_PATTERN.test(launchId)) return "A file on this message can't be read.";
    out.push({ ...entry, launchId });
  }
  return out;
}

/** Every file named must be one of the caller's uploads, at the size it says. */
async function attachmentsUploaded(env: CloudEnv, userId: string, attachments: CloudChatMessageAttachment[]): Promise<string | null> {
  if (!attachments.length) return null;
  const bucket = env.CLOUD_CHATS;
  if (!bucket) return "DAEX Cloud can't keep files right now. Send without them.";
  const heads = await Promise.all(attachments.map((file) => bucket.head(`launches/${userId}/${file.launchId}/${file.fileId}`)));
  for (let index = 0; index < attachments.length; index += 1) {
    const file = attachments[index]!;
    const head = heads[index];
    if (!head || head.size !== file.sizeBytes) return `Upload "${file.name}" first, then send the message.`;
  }
  return null;
}

/**
 * A message's files stay as long as the message can wait: the drafts they were
 * uploaded to live a day from the upload, and a message queued late in that
 * day would lose its files before its computer reads them.
 */
async function keepDraftFiles(env: CloudEnv, userId: string, attachments: CloudChatMessageAttachment[], now: number): Promise<void> {
  const launchIds = [...new Set(attachments.map((file) => file.launchId))];
  if (!launchIds.length) return;
  await env.DB.batch(launchIds.map((launchId) => env.DB.prepare(`
    update cloud_launches set expires_at = max(expires_at, ?) where launch_id = ? and user_id = ? and state = 'draft'
  `).bind(now + CLOUD_CHAT_MESSAGE_TTL_MS, launchId, userId)));
}

/**
 * A message that starts a new computer brings its files to that launch: the
 * start reads them under its own id. The new id gets a draft row first, so a
 * start that is refused (or answered by another launch) leaves files the cron
 * removes with the draft.
 */
async function copyFilesToLaunch(env: CloudEnv, userId: string, attachments: CloudChatMessageAttachment[], launchId: string, now: number): Promise<Response | null> {
  if (!attachments.length) return null;
  const bucket = env.CLOUD_CHATS;
  if (!bucket) return badRequest("DAEX Cloud can't keep files right now. Send without them.");
  // The copies count against the account's drafts like an upload: a refused start leaves them until the draft expires.
  if (!await insertDraft(env, userId, launchId, attachments.reduce((total, file) => total + file.sizeBytes, 0), now)) return draftsFull(userId);
  const fetched = await Promise.all(attachments.map(async (file) => ({
    file,
    object: await bucket.get(r2KeyOf(userId, file.launchId, file.fileId)),
  })));
  const missing = fetched.find(({ file, object }) => !object || object.size !== file.sizeBytes);
  if (missing) {
    await Promise.all(fetched.map(({ object }) => object?.body?.cancel?.().catch(() => undefined)));
    return badRequest(`Upload "${missing.file.name}" first, then send the message.`);
  }
  await runWithConcurrency(fetched, 2, async ({ file, object }) => {
    if (!object) return;
    await bucket.put(r2KeyOf(userId, launchId, file.fileId), await object.arrayBuffer(), {
      httpMetadata: { contentType: object.httpMetadata?.contentType ?? "application/octet-stream" },
    });
  });
  return null;
}

/** The per-chat and per-account caps, and the minute rate limit. A response when the send is refused. */
async function capsRefusal(env: CloudEnv, userId: string, chat: QueueTarget, now: number): Promise<Response | null> {
  const counts = await env.DB.prepare(`
    select
      (select count(*) from cloud_chat_messages where user_id = ? and created_at > ?) as recent,
      (select count(*) from cloud_chat_messages where user_id = ? and machine_key = ? and chat_id = ? and state in ${OPEN_STATES}) as open_chat,
      (select count(*) from cloud_chat_messages where user_id = ? and state in ${OPEN_STATES} and created_at > ?) as open_account
  `).bind(userId, now - 60_000, userId, chat.machine_key, chat.chat_id, userId, now - CLOUD_CHAT_MESSAGE_TTL_MS)
    .first<{ recent: number; open_chat: number; open_account: number }>();
  if ((counts?.recent ?? 0) >= CLOUD_CHAT_MESSAGES_PER_MINUTE) {
    logCloud("cloud.chat_message_rate_limited", { userId });
    return fail("rate_limited", "You sent a lot of messages in the last minute. Wait a moment, then send again.", 429);
  }
  if ((counts?.open_chat ?? 0) >= CLOUD_CHAT_MESSAGES_OPEN_PER_CHAT) {
    return fail("too_many_messages", `This chat already has ${CLOUD_CHAT_MESSAGES_OPEN_PER_CHAT} messages waiting. Wait for them to be sent, then send again.`, 429);
  }
  if ((counts?.open_account ?? 0) >= CLOUD_CHAT_MESSAGES_OPEN_PER_ACCOUNT) {
    return fail("too_many_messages", `Your chats already have ${CLOUD_CHAT_MESSAGES_OPEN_PER_ACCOUNT} messages waiting. Wait for them to be sent, then send again.`, 429);
  }
  return null;
}

type SendInput = {
  connectionPresetId?: string;
  openCodeSelection?: ConnectionSelection;
  connectionKeyVersion?: string;
  messageId: string;
  text: string;
  attachments: CloudChatMessageAttachment[];
  provider: string | null;
  modelId: string | null;
  settings: CloudChatMessageSettings | null;
  /** The new computer's size, when the person picked one; used only by a launch. */
  size?: CloudSize | null;
  /** Sent by an outside agent (`origin: "mcp"`). Left out: a person. */
  outsideAgent?: boolean;
  /** A bot ask (`origin: "bot"`): never a person's act (no proof, no Free Models meter start over). */
  botAsk?: CloudBotAskEnvelope | null;
  /** A remote child/scout completion wake (`origin: "wake"`): drained via `acceptRemoteWake`, never a person's act. */
  remoteWake?: CloudRemoteWakeEnvelope | null;
  /** The app sends `X-ADE-Pricing: 3`: a new computer with no size named is the lane's last size. */
  restoresLastSize?: boolean;
};

type InsertWhere = { instanceId: string | null; launchId: string | null; viaLaunch: boolean };

/** The answer's word that the controls were kept (`CloudChatMessageAddResult.controlsKept`). */
function controlsKeptOf(message: { settings?: CloudChatMessageSettings | null }): { controlsKept?: true } {
  return message.settings?.controls ? { controlsKept: true } : {};
}
/** A send whose controls change the chat's access level: it runs only where they are applied. A CLI ignores them. */
function requiresControls(input: Pick<SendInput, "settings">, chat: Pick<QueueTarget, "kind">): boolean {
  return input.settings?.controlsRequired === true && chat.kind !== "cli";
}
type Inserted = { row: ChatMessageRow; created: boolean };

/**
 * Queues one message. With `copyAt`, only while the chat's or CLI's saved
 * copy is still at this address, read in the insert itself: a move that took
 * the copy since `resolveTarget` read it leaves nothing queued here, where no
 * computer would drain it. Null then. `onlyLive`: nor when the computer it
 * names was deleted since it was picked.
 */
async function insertRow(env: CloudEnv, keys: UserKeys, userId: string, chat: Pick<QueueTarget, "machine_key" | "chat_id">, input: SendInput, where: InsertWhere & { copyAt: QueueTarget["kind"]; onlyLive?: boolean }, now: number): Promise<Inserted | null>;
async function insertRow(env: CloudEnv, keys: UserKeys, userId: string, chat: Pick<QueueTarget, "machine_key" | "chat_id">, input: SendInput, where: InsertWhere, now: number): Promise<Inserted>;
async function insertRow(
  env: CloudEnv,
  keys: UserKeys,
  userId: string,
  chat: Pick<QueueTarget, "machine_key" | "chat_id">,
  input: SendInput,
  where: InsertWhere & { copyAt?: QueueTarget["kind"]; onlyLive?: boolean },
  now: number,
): Promise<Inserted | null> {
  const sealed = await sealJson(keys, bodyAad({ user_id: userId, message_id: input.messageId }), {
    text: input.text,
    attachments: input.attachments,
    ...(input.settings ? { settings: input.settings } : {}),
    ...(input.connectionPresetId ? { connectionPresetId: input.connectionPresetId } : {}),
    ...(input.openCodeSelection ? { openCodeSelection: input.openCodeSelection } : {}),
    ...(input.connectionKeyVersion ? { connectionKeyVersion: input.connectionKeyVersion } : {}),
    ...(input.remoteWake ? { origin: "wake", remoteWake: input.remoteWake } : input.botAsk ? { origin: "bot", botAsk: input.botAsk } : {}),
  });
  const copyHere = where.copyAt === "cli"
    ? "where exists (select 1 from cloud_session_copies where user_id = ? and machine_key = ? and session_id = ? and kind = 'cli')"
    : where.copyAt === "chat"
      ? "where exists (select 1 from cloud_chat_copies where user_id = ? and machine_key = ? and chat_id = ?)"
      : "";
  const live = copyHere && where.onlyLive
    ? "and exists (select 1 from cloud_computers where instance_id = ? and deleted_at is null and mac_delete_after_save_at is null)"
    : "";
  const insert = () => env.DB.prepare(`
    insert into cloud_chat_messages (user_id, machine_key, chat_id, message_id, instance_id, launch_id, via_launch, seq, body_sealed, provider, model_id, state, created_at, updated_at)
    select ?, ?, ?, ?, ?, ?, ?, coalesce((select max(seq) from cloud_chat_messages where user_id = ? and machine_key = ? and chat_id = ?), 0) + 1, ?, ?, ?, 'queued', ?, ?
    ${copyHere} ${live}
    on conflict (user_id, machine_key, chat_id, message_id) do nothing
    returning *
  `).bind(
    userId, chat.machine_key, chat.chat_id, input.messageId, where.instanceId, where.launchId, where.viaLaunch ? 1 : 0,
    userId, chat.machine_key, chat.chat_id,
    sealed, input.provider, input.modelId, now, now,
    ...(copyHere ? [userId, chat.machine_key, chat.chat_id] : []),
    ...(live ? [where.instanceId] : []),
  ).all<ChatMessageRow>();
  let inserted: ChatMessageRow | null;
  try {
    inserted = (await insert()).results?.[0] ?? null;
  } catch (error) {
    // Two sends raced for the same place: the next one is free now.
    if (!(error instanceof Error && /UNIQUE/i.test(error.message))) throw error;
    inserted = (await insert()).results?.[0] ?? null;
  }
  // The row the insert wrote, as it wrote it: a move that takes it to another key right after still finds it sent.
  if (inserted) return { row: inserted, created: true };
  // Nothing inserted: the same message id again (its row answers), or the copy moved before the insert.
  const existing = await readRow(env, userId, chat.machine_key, chat.chat_id, input.messageId);
  if (existing) return { row: existing, created: false };
  if (where.copyAt) {
    // The same id again, which a move took to the chat's new key right after the first send stored it:
    // a move keeps the chat's id and its messages' ids, so the message is found by those. It was sent.
    const moved = await env.DB.prepare("select * from cloud_chat_messages where user_id = ? and chat_id = ? and message_id = ? limit 1")
      .bind(userId, chat.chat_id, input.messageId).first<ChatMessageRow>();
    return moved ? { row: moved, created: false } : null;
  }
  throw new Error("A queued message wasn't stored.");
}

async function handleSend(request: Request, env: CloudEnv, userId: string, machineKey: string, chatId: string, deps: ChatMessageDeps): Promise<Response> {
  const { now } = deps;
  const body = await readJson(request);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const messageId = typeof body.messageId === "string" && LAUNCH_MESSAGE_ID.test(body.messageId) ? body.messageId : null;
  const text = typeof body.text === "string" ? body.text : null;
  if (!messageId || text == null) return badRequest("A message needs its id and its text.");
  if (text.length > CLOUD_CHAT_MESSAGE_MAX_CHARS) return badRequest("The message is too long.");
  const attachments = parseChatAttachments(body.attachments);
  if (typeof attachments === "string") return badRequest(attachments);
  if (!text.trim() && attachments.length === 0) return badRequest("The message is empty.");
  const provider = body.provider == null ? null : shortString(body.provider, 40);
  const modelId = body.modelId == null ? null : shortString(body.modelId, 300);
  // Known keys and short values only; anything else is left out.
  const settings = cloudChatMessageSettingsOf(body.settings);
  // The size of a new computer, when this message makes one: a size ADE Cloud offers, or left out.
  const size = askedSize(body);
  if (size === null || size?.type === "mac") return badRequest("That size isn't one DAEX Cloud offers.");
  // `origin: "bot"`: a chat or another bot asking a cloud bot. Its envelope is required and read strictly.
  const botAsk = body.origin === "bot" ? parseBotAsk(body.botAsk) : null;
  if (body.origin === "bot" && !botAsk) return badRequest(`A ${BRAND.BOT_NOUN}'s ask needs who asked.`);
  if (botAsk && botAsk.hops > BOT_ASK_MAX_HOPS) return fail("bot_ask_too_deep", `This ask was passed between ${BRAND.BOTS_NOUN} too many times.`, 409);

  const chat = await resolveTarget(env, userId, machineKey, chatId);
  if (!chat) {
    // Manual delete purges saved copies; still tell scout senders the computer is gone so they relaunch.
    if (!(await sessionDeleted(env, userId, chatId)) && await deletedScoutComputerFor(env, userId, machineKey, null)) {
      return botComputerGone(Boolean(botAsk));
    }
    return notFound();
  }
  // Clients treat update_needed as permission to wake and send directly.
  // A bound mention must stay in the draft if the queue cannot verify it.
  const boundMention = hasBoundModelMention(text);
  const unsupported = (reason: string) => fail(boundMention ? "route_needs_computer" : "update_needed", reason, 409);
  // A required control this server can't keep: an ordinary send may go directly.
  // A CLI ignores controls, so its message goes without them.
  if (chat.kind !== "cli" && !cloudChatMessageRequiredControlsKept(body.settings, settings)) {
    return unsupported(CONTROLS_NOT_CARRIED_MESSAGE);
  }
  const [keys, repeat] = await Promise.all([
    userKeys(env, userId, now),
    readRow(env, userId, chat.machine_key, chat.chat_id, messageId),
  ]);
  if (!keys) return unavailable();

  // The same id again is the same message: its answer, with no second wake. Its row names the computer it went to,
  // which can be the one that has the lane (`laneTargetOf`).
  if (repeat) {
    const routed = repeat.via_launch ? null : await queueComputerOf(env, userId, { ...chat, instance_id: repeat.instance_id ?? chat.instance_id });
    const wake: CloudWakeOutcome = repeat.via_launch
      ? { state: "launching", launchId: repeat.launch_id }
      : routed?.held
        ? { state: "moving" }
        : { state: routed?.computer && routed.computer.status === "running" ? "awake" : "waking" };
    const stored = await openBody(keys, repeat);
    return json({
      message: await messageOf(env, keys, repeat, deps, stored),
      wake,
      ...controlsKeptOf(stored),
    } satisfies CloudChatMessageAddResult, 200);
  }

  const capped = await capsRefusal(env, userId, chat, now);
  if (capped) return capped;
  let botTarget: Awaited<ReturnType<typeof queueComputerOf>> | null = null;
  if (botAsk) {
    // A bot ask goes only to that bot's own computer, never through a launch (the app starts the bot's computer
    // with `kind: "bot"`, then asks again). Nothing is stored on a refusal.
    const target = botTarget = await queueComputerOf(env, userId, chat, botAsk.botId);
    // Never "gone" while a move holds it: the asker would clear its home and start another computer.
    if (target.held && !target.computer) return fail("computer_busy", `This ${BRAND.BOT_NOUN}'s computer is moving to a new one. Ask again in a minute.`, 409);
    await withBotLink(env, target.computer);
    const lives = target.computer ? await scoutLivesOn(env, userId, target.computer, botAsk.botId, target.held || target.unread === true) : false;
    if (lives === "unknown") return fail("unavailable", `DAEX couldn't check where this ${BRAND.BOT_NOUN} lives right now. Ask again in a minute.`, 503);
    if (!target.computer || !lives) return botComputerGone(true);
    // A person's message waits for "Sign in again", which they see on the chat. An agent sees nothing there, so it is told now.
    if (target.computer.signed_out_at != null) return fail("computer_unavailable", CLOUD_COMPUTER_SIGNED_OUT_REFUSAL, 409);
  }
  const missingFile = await attachmentsUploaded(env, userId, attachments);
  if (missingFile) return badRequest(missingFile);
  await keepDraftFiles(env, userId, attachments, now);
  if (!deps.wake) return fail("unavailable", "DAEX Cloud can't wake computers right now. Try again soon.", 503);

  // `origin: "mcp"`: an outside agent (ADE MCP) sending; on the free plan it can't wake or start a computer.
  const input: SendInput = {
    messageId, text, attachments, provider, modelId, settings, size: size ?? null, outsideAgent: body.origin === "mcp",
    restoresLastSize: knowsPricingV3(request), botAsk,
  };
  // A send made while the computer sleeps must not change the payer.
  // Check before waking or provisioning, then keep the exact selection
  // inside the sealed message so a later edit cannot redirect the send.
  const facts = await chat.facts(keys);
  const edits = body.settings as Record<string, unknown> | undefined;
  const asked = edits?.presetId;
  if (edits?.openCodeSelection !== undefined || edits?.connectionKeyVersion !== undefined
    || (!facts.connectionKeyVersion && !isConnectionRoute(facts.presetId) && isOpenCodeConnectionModel(body.modelId))
    || body.openCodeSelection !== undefined || body.connectionKeyVersion !== undefined
    || body.connectionPresetId !== undefined || edits?.connectionPresetId !== undefined
    || ((facts.openCodeSelection || facts.connectionKeyVersion || isConnectionRoute(facts.presetId))
      && (body.credentialId || body.instanceId || body.cloudKeyVersion !== undefined
        || edits?.credentialId || edits?.instanceId || edits?.cloudKeyVersion !== undefined))
    || (facts.requiresLocalKey && (facts.provider === "opencode" || isConnectionRoute(facts.presetId)))) {
    return fail("route_needs_computer", CLOUD_CONNECTION_MISMATCH, 409);
  }
  if (facts.openCodeSelection || facts.connectionKeyVersion) {
    try {
      if (!facts.model || facts.provider !== "opencode" || facts.presetId || asked != null
        || (body.provider != null && body.provider !== facts.provider)
        || (body.modelId != null && body.modelId !== facts.model)) throw new Error(CLOUD_CONNECTION_MISMATCH);
      if (facts.openCodeSelection) {
        input.openCodeSelection = cloudConsoleSelection(facts.openCodeSelection, facts.openCodeSelection.keyVersion, facts.model);
      }
      input.connectionKeyVersion = input.openCodeSelection?.keyVersion ?? facts.connectionKeyVersion;
      input.provider = facts.provider;
      input.modelId = facts.model;
    } catch { return fail("route_needs_computer", CLOUD_CONNECTION_MISMATCH, 409); }
  }
  if (isConnectionRoute(facts.presetId) || (typeof asked === "string" && isConnectionRoute(asked.trim()))) {
    const route = decodeConnectionRoute(facts.presetId);
    if (!route || (asked !== undefined && asked !== facts.presetId)
      || facts.provider !== route.harness || (body.provider != null && body.provider !== route.harness)
      || (facts.model && facts.model !== route.model) || (body.modelId != null && body.modelId !== route.model)
      || (chat.kind === "cli" && route.harness === "copilot")) {
      return fail("route_needs_computer", CLOUD_CONNECTION_MISMATCH, 409);
    }
    input.connectionPresetId = facts.presetId!;
    input.provider = route.harness;
    input.modelId = route.model;
  }
  // The chat's computer, or the one a move took its lane to; `held` while a move of it runs.
  let own = botTarget ?? await queueComputerOf(env, userId, chat);
  if (own.computer && !own.held && !botAsk && await notRestoredOn(env, userId, chat.chat_id, own.computer.instance_id)) own = { computer: null, held: false, landsOn: null };
  // Its own is gone: the live computer that has its lane, before a new one is made.
  const onLane = own.computer || own.held || botAsk ? null : await laneTargetOf(env, userId, chat, now);
  const { computer, held, landsOn } = onLane ? await queueComputerOf(env, userId, onLane) : own;
  if (held && !computer) return fail("computer_busy", "This chat's computer is moving to a new one. Send the message again in a minute.", 409);
  // A mention pins a child, never the chat's own billing. Check the
  // destination before a wake proof, even when the parent has no route.
  if (computer && !held) {
    const pinnedParent = computer.ade_version_at != null && (input.connectionPresetId || input.connectionKeyVersion);
    if (((boundMention || pinnedParent) && !namesFeature(computer.ade_features, CLOUD_CONNECTION_FEATURE))
      || (boundMention && !namesFeature(computer.ade_features, "chat_queue"))) return unsupported(CONNECTION_UPDATE_NEEDED);
  }
  // Required controls, for a computer whose last boot report said it can't apply them: the app wakes it and sends
  // itself, before any wake check (a proof) runs. No report yet, or a held send (the new computer's report is
  // not in), is decided when the computer drains it (`routeComputerMessages`).
  if (computer && requiresControls(input, chat) && !held && computer.ade_version_at != null && !namesFeature(computer.ade_features, CONTROLS_FEATURE)) {
    return unsupported(CONTROLS_UPDATE_NEEDED_MESSAGE);
  }
  if (computer) {
    // Every refusal runs before the row is written: a refused send stores nothing.
    // A held send runs only the plan's refusals: no wake happens (`heldCheck`).
    const asker = { outsideAgent: input.outsideAgent === true };
    // A person's message: at 0 credits it can be the computer's ad-price proof (`adProof.ts`). A bot ask is not a
    // person's act: its check names no message, so it backs no proof and opens no window (Ads invariants).
    const checked = held
      ? (await deps.wake.heldCheck(computer, asker, landsOn)) ?? { state: "moving" as const }
      : await deps.wake.check(computer, asker.outsideAgent || input.botAsk ? asker : { ...asker, message: { chatId: chat.chat_id, messageId } });
    if (checked instanceof Response) return checked;
    // Every bot of the account together, per UTC day, in one upsert (`CLOUD_BOT_QUEUE_ASKS_PER_ACCOUNT_DAY`), after
    // every refusal above, so an ask that was refused costs no place; nothing is written or woken before it.
    if (input.botAsk && !await takeRequest(env, userId, "bot_queue_asks", now)) {
      return fail("rate_limited", `Your ${BRAND.BOTS_NOUN} asked each other too many times today. Try again tomorrow.`, 429);
    }
    // A failed launch's computer is the person's from here: no sweep deletes it under the message. Not a running
    // one's: should that launch fail or be cancelled, its computer goes as before, and the message can be sent again.
    if (onLane) await noteLaunchComputerUse(env, computer.instance_id, now, ["failed"]);
    const where: InsertWhere = { instanceId: computer.instance_id, launchId: null, viaLaunch: false };
    // A chat with no saved copy has none for the insert to find.
    const inserted = chat.bare
      ? await insertRow(env, keys, userId, chat, input, where, now)
      : await insertRow(env, keys, userId, chat, input, { ...where, copyAt: chat.kind, onlyLive: onLane != null }, now);
    // The chat moved to another machine since it was read (or its lane's computer was deleted): nothing is queued, and a send again reaches it there.
    if (!inserted) return fail("chat_moved", "This chat moved to another machine just as the message was sent. Send it again.", 409);
    const { row, created } = inserted;
    // Pricing v3: an outside agent's work gives the computer the full price (`adPrice.ts`).
    if (input.outsideAgent && created) await noteOutsideAgentWork(env as GravityEnv, computer, now);
    // A move holds it: nothing wakes the old computer or asks it to send, and the move hands it on.
    const askTo = held ? await computerAfterHold(env, userId, onLane ?? chat, computer, now) : computer;
    if (askTo) {
      const work = wakeQueued(deps.wake, askTo, userId, "message", !input.botAsk && !input.outsideAgent);
      if (deps.waitUntil) deps.waitUntil(work);
      else await work;
    }
    const wake: CloudWakeOutcome = { state: held && askTo ? "awake" : checked.state };
    logCloud("cloud.chat_message_queued", { userId, instanceId: computer.instance_id, wake: wake.state });
    // Another request with the same id may have stored the message first: the answer is about the stored one.
    return json({ message: await messageOf(env, keys, row, deps), wake, ...controlsKeptOf(created ? input : await openBody(keys, row)) } satisfies CloudChatMessageAddResult, created ? 201 : 200);
  }
  // A scout's computer is gone (idle cleanup, plan cleanup, manual delete, provider removal): never start a lane launch.
  if (input.botAsk || await deletedScoutComputerFor(env, userId, chat.machine_key, chat.instance_id)) {
    return botComputerGone(Boolean(input.botAsk));
  }
  return await sendThroughLaunch(env, keys, userId, chat, facts, input, deps);
}

/**
 * `POST /cloud/chats/:m/:c/messages/wake`: hands an undelivered remote child
 * or scout completion wake to the target cloud chat's message queue before the
 * child's computer rests. Never starts a new continue-launch computer, never
 * counts as a person's ad-price proof, and refuses older target computers that
 * have not advertised `remote_wake`.
 */
async function handleSendWake(request: Request, env: CloudEnv, userId: string, machineKey: string, chatId: string, deps: ChatMessageDeps): Promise<Response> {
  const { now } = deps;
  const body = await readJson(request);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const messageId = typeof body.messageId === "string" && LAUNCH_MESSAGE_ID.test(body.messageId) ? body.messageId : null;
  const remoteWake = parseRemoteWake(body.remoteWake);
  if (!messageId || !remoteWake) return badRequest("A remote wake needs its id and a valid wake envelope.");
  if (remoteWake.parentChatSessionId !== chatId) return badRequest("The wake's parent chat must match the route.");

  const chat = await resolveTarget(env, userId, machineKey, chatId);
  if (!chat || chat.kind !== "chat") return notFound();

  const [keys, repeat] = await Promise.all([
    userKeys(env, userId, now),
    readRow(env, userId, chat.machine_key, chat.chat_id, messageId),
  ]);
  if (!keys) return unavailable();

  if (repeat) {
    const routed = repeat.via_launch ? null : await queueComputerOf(env, userId, chat);
    const wake: CloudWakeOutcome = repeat.via_launch
      ? { state: "launching", launchId: repeat.launch_id }
      : routed?.held
        ? { state: "moving" }
        : { state: routed?.computer && routed.computer.status === "running" ? "awake" : "waking" };
    return json({ message: await messageOf(env, keys, repeat, deps), wake } satisfies CloudChatMessageAddResult, 200);
  }

  const capped = await capsRefusal(env, userId, chat, now);
  if (capped) return capped;
  if (!deps.wake) return fail("unavailable", "DAEX Cloud can't wake computers right now. Try again soon.", 503);

  const { computer, held, landsOn } = await queueComputerOf(env, userId, chat);
  if (held && !computer) return fail("computer_busy", "This chat's computer is moving to a new one. Send the message again in a minute.", 409);
  if (!computer) return fail("computer_deleted", "This chat's computer is gone.", 409);
  if (!held && computer.ade_version_at != null && !namesFeature(computer.ade_features, REMOTE_WAKE_FEATURE)) {
    return fail("update_needed", REMOTE_WAKE_UPDATE_NEEDED_MESSAGE, 409);
  }

  const asker = { outsideAgent: false };
  const checked = held
    ? (await deps.wake.heldCheck(computer, asker, landsOn)) ?? { state: "moving" as const }
    : await deps.wake.check(computer, asker);
  if (checked instanceof Response) return checked;

  const input: SendInput = {
    messageId,
    text: "",
    attachments: [],
    provider: null,
    modelId: null,
    settings: null,
    remoteWake,
  };
  const where: InsertWhere = { instanceId: computer.instance_id, launchId: null, viaLaunch: false };
  const inserted = chat.bare
    ? await insertRow(env, keys, userId, chat, input, where, now)
    : await insertRow(env, keys, userId, chat, input, { ...where, copyAt: chat.kind }, now);
  if (!inserted) return fail("chat_moved", "This chat moved to another machine just as the wake was queued.", 409);
  const { row, created } = inserted;
  const askTo = held ? await computerAfterHold(env, userId, chat, computer, now) : computer;
  if (askTo) {
    const work = wakeQueued(deps.wake, askTo, userId, "remote_wake", false);
    if (deps.waitUntil) deps.waitUntil(work);
    else await work;
  }
  const wake: CloudWakeOutcome = { state: held && askTo ? "awake" : checked.state };
  logCloud("cloud.chat_remote_wake_queued", { userId, instanceId: computer.instance_id, wake: wake.state });
  return json({ message: await messageOf(env, keys, row, deps), wake } satisfies CloudChatMessageAddResult, created ? 201 : 200);
}

/**
 * A held send's row is written, and the move may have stopped holding it
 * meanwhile: a cancel gave the old computer the lane back and asked it to
 * send what was held, or the new computer took the lane and the last
 * hand-over ran. Nothing would ask for this row then. The route is read
 * again: while the move still holds it, null (the move hands it on). Else it
 * goes where the lane is now, and the computer there is returned to be asked
 * to send it, only when it runs: an asleep one sends it at its next wake, as
 * the move's own cancel leaves it (`sendHeldOnSource`), since a held send ran
 * none of the wake's checks.
 */
async function computerAfterHold(env: CloudEnv, userId: string, chat: QueueTarget, heldOn: ComputerRow, now: number): Promise<ComputerRow | null> {
  const after = await queueComputerOf(env, userId, chat);
  if (after.held || !after.computer) return null;
  if (after.computer.instance_id !== heldOn.instance_id) {
    await env.DB.batch(handOverQueuedMessagesStatements(env, { userId, fromInstanceId: heldOn.instance_id, toInstanceId: after.computer.instance_id, now }));
  }
  logCloud("cloud.chat_message_hold_ended", { userId, instanceId: after.computer.instance_id, status: after.computer.status });
  return after.computer.status === "running" && after.computer.idle_claimed_at == null ? after.computer : null;
}

/**
 * The chat's computer is gone: a launch for the same lane continues it
 * (`continueChat`) and carries this message. A launch already continuing it
 * takes the message as one more launch message.
 */
async function sendThroughLaunch(env: CloudEnv, keys: UserKeys, userId: string, chat: QueueTarget, facts: TargetFacts, input: SendInput, deps: ChatMessageDeps): Promise<Response> {
  const { now } = deps;
  const gone = (why: string) => fail("computer_deleted", why, 409);
  if (facts.requiresLocalKey || (chat.kind === "cli" && facts.provider === "opencode" && !input.connectionKeyVersion)) {
    return fail("route_needs_computer", CLOUD_CONNECTION_MISMATCH, 409);
  }
  if (!chat.lane_id || !UUID_PATTERN.test(chat.lane_id)) {
    return gone("This chat's computer is gone and DAEX doesn't know its lane, so it can't continue it. Start a new chat in the lane.");
  }
  const controlsRequired = requiresControls(input, chat);
  const running = await activeContinueLaunch(env, userId, chat.lane_id, chat.chat_id);
  if (running) {
    // A launch's later messages carry no settings: a changed access level would not go with this one.
    if (controlsRequired) return fail("controls_need_computer", CONTROLS_MOVING_MESSAGE, 409);
    return await addToLaunch(env, keys, userId, chat, input, running, deps);
  }

  const lane = await laneFactsForChat(env, userId, chat);
  const provider = input.provider ?? facts.provider;
  // A CLI needs no model: the computer restores it from its capsule with its own settings, or starts it fresh.
  const modelId = input.modelId ?? facts.model ?? (chat.kind === "cli" ? "" : null);
  const origin = await cloneOriginOf(env.DB, userId, launchOriginOf(lane.projectOrigin ?? chat.project_key));
  if (!provider || modelId == null || !origin) {
    return gone(chat.kind === "cli"
      ? "This CLI's computer is gone and DAEX can't tell which CLI or repository it used. Start a new CLI in the lane."
      : "This chat's computer is gone and DAEX can't tell which agent or repository it used. Start a new chat in the lane.");
  }
  // A Mac lane continues on a Mac while the switch reaches the account; otherwise the lane reads as a plain one
  // (\`lanesWithoutComputer.ts\`) and continues on Linux, as the person was shown.
  const macShown = lane.mac && await macReaches(env, userId);
  // An app that knows Pricing v3 shows the lane's last size before the send and gets it: a named size wins,
  // also over a Mac, and one that can't start now is refused as a new start of it is (never another size).
  // An older app gets today's: Small, or bigger if the project needed it, and a Mac lane its Mac.
  const last = input.restoresLastSize && !input.size && lane.size ? laneSizeOf(lane.size, macShown) : null;
  const onMac = input.restoresLastSize ? last?.type === "mac" : macShown;
  // The new computer applies the controls before the message only on an image that can (`chat_controls`).
  if (controlsRequired && !await launchImageSupports(env, onMac, CONTROLS_FEATURE)) {
    return fail("controls_need_computer", CONTROLS_NEW_COMPUTER_MESSAGE, 409);
  }
  if (hasBoundModelMention(input.text) && !await launchImageSupports(env, onMac, CLOUD_CONNECTION_FEATURE)) {
    return fail("route_needs_computer", CONNECTION_UPDATE_NEEDED, 409);
  }
  // One with no tier (`sizeId` null) comes back only when the app names it: the apps in use show such a lane as Small.
  const lastSize = last?.sizeId ? sizeOfKey(last.shapeId) : null;
  // A legacy size is made again only for the lane that ran at it.
  if (input.size && isLegacySize(input.size) && input.size !== (lane.size && sizeOfKey(laneSizeOf(lane.size, macShown).shapeId))) return badRequest(LEGACY_SIZE_MESSAGE);
  const size = input.size ?? lastSize ?? cloudSizeForTier("small")!;
  const parsed: ParsedLaunchRequest = {
    launchId: crypto.randomUUID(),
    kind: "chat",
    // A picked or restored size stays; Small left to DAEX may move up once (`startSizeOf`). A Mac has one size.
    ...launchSizeFields(size),
    sizeChoice: input.size || onMac || size.tier !== "small" ? "picked" : "default",
    ...(onMac ? { os: "mac" as const } : {}),
    project: { origin },
    lane: {
      id: chat.lane_id,
      name: lane.laneName ?? facts.laneName ?? "Lane",
      ...(lane.branch ? { existingBranch: lane.branch } : {}),
      // The lane keeps the color its last computer saved with the chat.
      ...(facts.laneColor ? { color: facts.laneColor } : {}),
    },
    chat: {
      provider,
      modelId,
      // The restore takes the chat's own permission mode from its capsule; this is the fallback.
      permissions: "default",
      prompt: input.text,
      ...(input.attachments.length ? { attachments: input.attachments.map(({ launchId: _launchId, ...file }) => file) } : {}),
      messageId: input.messageId,
    },
    // An outside agent's send makes the launch an outside agent's, so the free plan refuses it as a create.
    madeBy: input.outsideAgent ? { kind: "agent", agent: "mcp" } : { kind: "person" },
    channel: "beta",
    continueChat: {
      machineKey: chat.machine_key,
      chatId: chat.chat_id,
      ...(input.connectionPresetId ? { connectionPresetId: input.connectionPresetId } : {}),
      ...(input.openCodeSelection ? { openCodeSelection: input.openCodeSelection } : {}),
      ...(input.connectionKeyVersion ? { connectionKeyVersion: input.connectionKeyVersion } : {}),
      ...(chat.kind === "cli" ? { kind: "cli" as const } : {}),
      ...(input.settings && chat.kind !== "cli" ? { settings: input.settings } : {}),
    },
  };
  const filesRefused = await copyFilesToLaunch(env, userId, input.attachments, parsed.launchId, now);
  if (filesRefused) return filesRefused;
  const started = await deps.wake!.startLaunch(parsed);
  if (started.status !== 200 && started.status !== 201) return started;
  const record = await started.clone().json() as CloudLaunchRecord;
  // Another send started it first: this message rides along as one more launch message.
  if (record.launchId !== parsed.launchId) {
    // Its later messages carry no settings, as with a launch found running above.
    if (controlsRequired) return fail("controls_need_computer", CONTROLS_MOVING_MESSAGE, 409);
    const latest = await env.DB.prepare("select * from cloud_launches where launch_id = ?").bind(record.launchId).first<LaunchRow>();
    if (!latest) return fail("launch_closed", "This launch isn't running. Check the chat and send again.", 409);
    return await addToLaunch(env, keys, userId, chat, input, latest, deps);
  }
  const { row, created } = await insertRow(env, keys, userId, chat, input, { instanceId: null, launchId: record.launchId, viaLaunch: true }, now);
  logCloud("cloud.chat_message_launch", { userId, launchId: record.launchId });
  return json({
    message: await messageOf(env, keys, row, deps),
    wake: { state: "launching", launchId: record.launchId },
    ...controlsKeptOf(created ? input : await openBody(keys, row)),
  } satisfies CloudChatMessageAddResult, 201);
}

async function addToLaunch(env: CloudEnv, keys: UserKeys, userId: string, chat: QueueTarget, input: SendInput, launch: LaunchRow, deps: ChatMessageDeps): Promise<Response> {
  if (input.attachments.length) return badRequest("Files can't be added while the chat moves to its new computer. Send them once it is ready.");
  const { now } = deps;
  const request = recordOf(launch, now).request;
  if (input.connectionPresetId !== request?.continueChat?.connectionPresetId
    || input.connectionKeyVersion !== request?.continueChat?.connectionKeyVersion
    || (input.connectionKeyVersion && input.modelId !== request?.chat?.modelId)
    || !sameConsoleSelection(input.openCodeSelection, request?.continueChat?.openCodeSelection)) {
    return fail("route_needs_computer", CLOUD_CONNECTION_MISMATCH, 409);
  }
  // Later messages run on the opening route. Never queue a different pick
  // under that route's billing. An explicit null leaves a preset, whereas
  // omission keeps the saved chat's preset, which may still be unknown here.
  if (chat.kind !== "cli") {
    const preset = input.settings?.presetId;
    if ((input.provider != null && input.provider !== request?.chat?.provider)
      || (input.modelId != null && input.modelId !== request?.chat?.modelId)
      || (preset !== undefined && preset !== (request?.continueChat?.connectionPresetId ?? request?.continueChat?.settings?.presetId))) {
      return fail("route_needs_computer", "Your message wasn't sent. Wait for the chat to finish moving, then send it with the model or provider you picked.", 409);
    }
  }
  const added = await addLaunchMessage(env, launch, input.messageId, input.text, now);
  if (added instanceof Response) return added;
  const { row, created } = await insertRow(env, keys, userId, chat, input, { instanceId: null, launchId: launch.launch_id, viaLaunch: true }, now);
  return json({ message: await messageOf(env, keys, row, deps), wake: { state: "launching", launchId: launch.launch_id } } satisfies CloudChatMessageAddResult, created ? 201 : 200);
}

type LaneShape = { type: string; cpu: number; memory_gb: number };

/**
 * The lane a gone computer held: its lane-without-computer row first, else the computer's own row. \`mac\`: its
 * last computer was a DAEX Cloud Mac, so its next one is a Mac too (while the switch reaches the account).
 * \`size\`: that last computer's type, CPU and memory.
 */
async function laneFactsForChat(env: CloudEnv, userId: string, chat: QueueTarget): Promise<{ laneName: string | null; projectOrigin: string | null; branch: string | null; mac: boolean; size: LaneShape | null }> {
  const kept = await env.DB.prepare("select lane_name, project_origin, branch_ref, type, cpu, memory_gb from cloud_lanes_without_computer where user_id = ? and lane_id = ?")
    .bind(userId, chat.lane_id).first<{ lane_name: string; project_origin: string | null; branch_ref: string | null } & LaneShape>();
  if (kept) return { laneName: kept.lane_name, projectOrigin: kept.project_origin, branch: kept.branch_ref, mac: kept.type === "mac", size: kept };
  const former = await env.DB.prepare(`
    select lane_name, lane_project_origin, lane_branch, type, cpu, memory_gb from cloud_computers where user_id = ? and lane_id = ? order by created_at desc limit 1
  `).bind(userId, chat.lane_id).first<{ lane_name: string | null; lane_project_origin: string | null; lane_branch: string | null } & LaneShape>();
  return { laneName: former?.lane_name ?? null, projectOrigin: former?.lane_project_origin ?? null, branch: former?.lane_branch ?? null, mac: former?.type === "mac", size: former ?? null };
}

async function handleCancel(env: CloudEnv, userId: string, machineKey: string, chatId: string, messageId: string, deps: ChatMessageDeps): Promise<Response> {
  const { now } = deps;
  const chat = await resolveTarget(env, userId, machineKey, chatId);
  if (!chat) return notFound();
  const row = await readRow(env, userId, chat.machine_key, chat.chat_id, messageId);
  if (!row) return messageNotFound();
  const keys = await userKeys(env, userId, now);
  if (!keys) return unavailable();
  if (row.via_launch && row.launch_id) {
    const result = await cancelLaunchMessageStatement(env, row.launch_id, messageId, now).run();
    if ((result.meta?.changes ?? 0) !== 1) {
      // The message that started the launch (a continue on a new computer) is sent by the launch itself:
      // until the agent starts, its cancel is the launch's cancel, and the launch's rules decide about its computer.
      const first = await env.DB.prepare("select 1 as first from cloud_launch_messages where launch_id = ? and message_id = ? and seq = 1 and state = 'queued'")
        .bind(row.launch_id, messageId).first();
      if (!first || !deps.wake) return fail("message_taken", "This message is already on its way to the chat.", 409);
      const cancelled = await deps.wake.cancelLaunch(row.launch_id);
      if (cancelled.status === 409) return fail("message_taken", "This message is already on its way to the chat.", 409);
      if (cancelled.status !== 200) return cancelled;
      await env.DB.prepare("update cloud_launch_messages set state = 'failed', error = 'Cancelled.', updated_at = ? where launch_id = ? and message_id = ? and seq = 1 and state = 'queued'")
        .bind(now, row.launch_id, messageId).run();
    }
  } else {
    const result = await env.DB.prepare(`
      update cloud_chat_messages set state = 'cancelled', updated_at = ? where user_id = ? and machine_key = ? and chat_id = ? and message_id = ? and state = 'queued'
    `).bind(now, userId, chat.machine_key, chat.chat_id, messageId).run();
    if ((result.meta?.changes ?? 0) !== 1) {
      const latest = (await readRow(env, userId, chat.machine_key, chat.chat_id, messageId))!;
      return fail("message_taken", "This message is already on its way to the chat.", 409, { state: latest.state });
    }
  }
  return json(await messageOf(env, keys, (await readRow(env, userId, chat.machine_key, chat.chat_id, messageId))!, deps));
}

/* ---- Computer routes: /cloud/instances/:id/messages[/:msg[/claim]] ---- */

async function computerMessageOf(env: CloudEnv, keys: UserKeys, row: ChatMessageRow, opened?: MessageBody): Promise<CloudComputerQueuedMessage> {
  const target = await resolveTarget(env, row.user_id, row.machine_key, row.chat_id);
  const facts = target ? await target.facts(keys) : null;
  const body = opened ?? await openBody(keys, row);
  return {
    ...(await messageOf(env, keys, row, { codexTerminal: true, antigravityRemote: true }, body)),
    ...(body.settings ? { settings: body.settings } : {}),
    ...(body.connectionPresetId ? { connectionPresetId: body.connectionPresetId } : {}),
    ...(body.openCodeSelection ? { openCodeSelection: body.openCodeSelection } : {}),
    ...(body.connectionKeyVersion ? { connectionKeyVersion: body.connectionKeyVersion } : {}),
    projectId: facts?.projectId ?? null,
    laneId: target?.lane_id ?? null,
    clientSendId: row.message_id,
    targetKind: target?.kind ?? "chat",
    ...(body.remoteWake
      ? { origin: "wake" as const, remoteWake: body.remoteWake }
      : body.botAsk
        ? { origin: "bot" as const, botAsk: body.botAsk }
        : {}),
  };
}

async function computerRow(env: CloudEnv, computer: ComputerRow, messageId: string): Promise<ChatMessageRow | null> {
  return await env.DB.prepare("select * from cloud_chat_messages where user_id = ? and instance_id = ? and message_id = ? and via_launch = 0 order by created_at limit 1")
    .bind(computer.user_id, computer.instance_id, messageId).first<ChatMessageRow>();
}

/**
 * Fail unclaimed messages when the current reader can't verify a connection
 * or apply required controls. Leave earlier claims to their original owner.
 */
async function failUnsupportedMessage(env: CloudEnv, computer: ComputerRow, row: ChatMessageRow, now: number, reason: string): Promise<void> {
  await env.DB.prepare(`
    update cloud_chat_messages set state = 'failed', error = ?, updated_at = ?
    where user_id = ? and instance_id = ? and message_id = ? and via_launch = 0 and state = 'queued'
  `).bind(reason, now, computer.user_id, computer.instance_id, row.message_id).run();
  logCloud("cloud.chat_message_controls_unsupported", { userId: computer.user_id, instanceId: computer.instance_id });
}

export async function routeComputerMessages(request: Request, env: CloudEnv, computer: ComputerRow, rest: string[], now: number): Promise<Response> {
  const keys = await userKeys(env, computer.user_id, now);
  if (!keys) return unavailable();
  // This read's own word, not the last boot report: an image rolled back since then names none.
  const featuresHeader = request.headers.get(CLOUD_COMPUTER_FEATURES_HEADER);
  const appliesControls = namesFeature(featuresHeader, CONTROLS_FEATURE);
  const verifiesConnections = namesFeature(featuresHeader, CLOUD_CONNECTION_FEATURE);
  const handlesRemoteWakes = namesFeature(featuresHeader, REMOTE_WAKE_FEATURE);
  // A message whose controls this reader can't apply. Queued, it fails (the person sends it again). Claimed (a newer
  // DAEX here took it, then the computer went back to an older one), it is neither listed nor claimed again: it may
  // have been sent already, so only its own claim's report ends it, or the unsent-message cleanup.
  const unsupportedReason = (body: MessageBody): string | null => {
    if (!verifiesConnections && (body.connectionPresetId || body.connectionKeyVersion
      || isConnectionRoute(body.settings?.presetId) || hasBoundModelMention(body.text))) return CONNECTION_UPDATE_NEEDED;
    return !appliesControls && body.settings?.controlsRequired === true ? CONTROLS_DRAIN_FAILED_MESSAGE : null;
  };
  const needsRemoteWake = (body: MessageBody): boolean => !handlesRemoteWakes && body.remoteWake != null;
  if (rest.length === 0) {
    if (request.method !== "GET") return messageNotFound();
    // Queued messages and ones this computer claimed but never finished (a restart mid-send), oldest first.
    // A move of this computer holds its queued ones: the new computer sends them (`moves.ts`).
    const page = async (offset: number): Promise<ChatMessageRow[]> => (await env.DB.prepare(`
      select * from cloud_chat_messages where instance_id = ? and user_id = ? and via_launch = 0 and state in ${OPEN_STATES}
        and not (state = 'queued' and ${MOVE_HOLDS_MESSAGES_SQL})
      order by created_at, seq limit ? offset ?
    `).bind(computer.instance_id, computer.user_id, CLOUD_CHAT_MESSAGES_LIST_MAX, offset).all<ChatMessageRow>()).results ?? [];
    const rows = await page(0);
    // Wakes an older DAEX here can't take stay queued (below): page past them, a few pages at most,
    // so the person's own messages behind them still reach this computer.
    if (!handlesRemoteWakes) {
      for (let pages = 1, last = rows.length; pages < 5 && last === CLOUD_CHAT_MESSAGES_LIST_MAX; pages += 1) {
        const more = await page(pages * CLOUD_CHAT_MESSAGES_LIST_MAX);
        rows.push(...more);
        last = more.length;
      }
    }
    const sendable: Array<{ row: ChatMessageRow; body: MessageBody }> = [];
    for (const row of rows) {
      if (sendable.length >= CLOUD_CHAT_MESSAGES_LIST_MAX) break;
      const body = await openBody(keys, row);
      const reason = unsupportedReason(body);
      if (reason) {
        if (row.state === "queued") await failUnsupportedMessage(env, computer, row, now, reason);
      } else if (needsRemoteWake(body)) {
        // Left queued, never failed: the sender already handed it over, so a DAEX
        // here that takes wakes (after an update) still delivers it, and the
        // unsent-message cleanup ends it if none ever does. Not logged: every list read sees it.
      } else {
        sendable.push({ row, body });
      }
    }
    return json({ messages: await Promise.all(sendable.map(({ row, body }) => computerMessageOf(env, keys, row, body))) });
  }
  const messageId = rest[0]!;
  if (!LAUNCH_MESSAGE_ID.test(messageId) || rest.length > 2) return messageNotFound();
  const body = await readJson(request);
  const claimId = typeof body?.claimId === "string" && CLAIM_ID.test(body.claimId) ? body.claimId : null;
  if (!claimId) return badRequest("A claim needs its claim id.");
  if (rest.length === 2) {
    if (rest[1] !== "claim" || request.method !== "POST") return messageNotFound();
    // A claim from a list read before this computer's DAEX changed: the same refusal as the list's.
    if (!appliesControls || !handlesRemoteWakes || !verifiesConnections) {
      const before = await computerRow(env, computer, messageId);
      if (!before) return messageNotFound();
      const opened = await openBody(keys, before);
      const reason = unsupportedReason(opened);
      if (reason) {
        if (before.state !== "queued") return fail("message_taken", reason, 409, { state: before.state });
        await failUnsupportedMessage(env, computer, before, now, reason);
        return fail("message_taken", reason, 409, { state: "failed" });
      }
      if (needsRemoteWake(opened)) {
        // Refused but kept queued for a DAEX that takes wakes (see the list above).
        return fail("message_taken", REMOTE_WAKE_UPDATE_NEEDED_MESSAGE, 409, { state: before.state });
      }
    }
    // One conditional write: a message is claimed once; the same claim again gets it back.
    // A queued one a move of this computer holds is not its to take (a list read before the move began).
    const claimed = await env.DB.prepare(`
      update cloud_chat_messages set state = 'sending', claim_id = ?, claimed_at = coalesce(claimed_at, ?), updated_at = ?
      where user_id = ? and instance_id = ? and message_id = ? and via_launch = 0
        and ((state = 'queued' and not ${MOVE_HOLDS_MESSAGES_SQL}) or (state in ('sending', 'waiting_for_sign_in') and claim_id = ?))
    `).bind(claimId, now, now, computer.user_id, computer.instance_id, messageId, claimId).run();
    const stored = await computerRow(env, computer, messageId);
    if (!stored) return messageNotFound();
    if ((claimed.meta?.changes ?? 0) < 1) {
      const why = stored.state === "queued" ? "This message waits for this computer's move to end." : "This message was already sent, claimed or cancelled.";
      return fail("message_taken", why, 409, { state: stored.state });
    }
    return json(await computerMessageOf(env, keys, stored));
  }
  if (request.method !== "PUT") return messageNotFound();
  const state = body?.state === "delivered" || body?.state === "failed" || body?.state === "waiting_for_sign_in" || body?.state === "sending" ? body.state : null;
  if (!state) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const signIn = state === "waiting_for_sign_in" ? parseSignIn(body?.signIn) : null;
  if (state === "waiting_for_sign_in" && !signIn) return badRequest("A sign-in wait needs the sign-in.");
  const sessionId = typeof body?.sessionId === "string" && ROW_ID.test(body.sessionId) ? body.sessionId : null;
  const error = state === "failed" ? clippedText(body?.error, 300) ?? "DAEX couldn't send this message to the chat." : null;
  // Only the claim that took it; a final state is final (the same report again answers the same).
  const written = await env.DB.prepare(`
    update cloud_chat_messages set state = ?, session_id = coalesce(?, session_id), error = ?, sign_in_json = ?, updated_at = ?
    where user_id = ? and instance_id = ? and message_id = ? and via_launch = 0 and claim_id = ?
      and (state in ('sending', 'waiting_for_sign_in') or state = ?)
  `).bind(
    state, sessionId, error, signIn ? JSON.stringify(signIn) : null, now,
    computer.user_id, computer.instance_id, messageId, claimId, state,
  ).run();
  const stored = await computerRow(env, computer, messageId);
  if (!stored) return messageNotFound();
  if ((written.meta?.changes ?? 0) < 1) return fail("message_taken", "This message isn't this computer's to finish.", 409, { state: stored.state });
  return json(await computerMessageOf(env, keys, stored));
}

/* ---- Lifecycle, for chats.ts, the account deletion and the cron ---- */

/** Rows the minute cron touches per tick, each kind: bounded, indexed (`cloud_chat_messages_state`). */
const CRON_BATCH = 200;

/**
 * The minute cron: a message still queued (or waiting on a sign-in) after
 * 24 hours fails with a plain reason, so it never arrives days later; a
 * final row is pruned after 7 days. A message a computer claimed and never
 * finished fails after the same 24 hours, never sent twice.
 */
export async function expireChatMessages(env: Pick<CloudEnv, "DB">, now = Date.now()): Promise<{ expired: number; pruned: number; launchSettled: number }> {
  // Messages a continue launch carries take their final state from it: first the ones its computer finished,
  // then the ones it never will (the launch failed, timed out, was cancelled or is gone), with its sentence.
  const finished = await env.DB.prepare(`
    update cloud_chat_messages set
      state = (select case when lm.state = 'failed' and lm.error = 'Cancelled.' then 'cancelled' else lm.state end
        from cloud_launch_messages lm where lm.launch_id = cloud_chat_messages.launch_id and lm.message_id = cloud_chat_messages.message_id),
      error = (select lm.error from cloud_launch_messages lm where lm.launch_id = cloud_chat_messages.launch_id and lm.message_id = cloud_chat_messages.message_id),
      updated_at = ?
    where rowid in (
      select m.rowid from cloud_chat_messages m
        join cloud_launch_messages lm on lm.launch_id = m.launch_id and lm.message_id = m.message_id
      where m.via_launch = 1
        and ((m.state in ${OPEN_STATES} and lm.state in ('delivered', 'failed')) or (m.state = 'failed' and lm.state = 'delivered'))
      limit ?
    )
  `).bind(now, CRON_BATCH).run();
  const neverSent = await env.DB.prepare(`
    update cloud_chat_messages set state = 'failed',
      error = coalesce(
        (select case
          when l.error in (?1, ?2, ?3) then ?4
          when l.state = 'cancelled' then ?5 when l.state = 'failed' then l.error end from cloud_launches l where l.launch_id = cloud_chat_messages.launch_id),
        ?6),
      updated_at = ?7
    where rowid in (
      select m.rowid from cloud_chat_messages m left join cloud_launches l on l.launch_id = m.launch_id
      where m.state in ${OPEN_STATES} and m.via_launch = 1
        and (l.launch_id is null or l.state in ('failed', 'cancelled')
          or (l.state in ('joining', 'needs_approval') and l.join_expires_at is not null and l.join_expires_at <= ?7))
        and not exists (select 1 from cloud_launch_messages lm where lm.launch_id = m.launch_id and lm.message_id = m.message_id and lm.state = 'delivered')
      limit ?8
    )
  `).bind(LAUNCH_ENDED_WITH_COMPUTER, LAUNCH_COMPUTER_DELETED, LEGACY_LAUNCH_COMPUTER_DELETED, COMPUTER_DELETED_CLAIMED_ERROR,
    LAUNCH_CANCELLED_SENTENCE, LAUNCH_FAILED_SENTENCE, now, CRON_BATCH).run();
  const launchSettled = (finished.meta?.changes ?? 0) + (neverSent.meta?.changes ?? 0);
  const expired = await env.DB.prepare(`
    update cloud_chat_messages set state = 'failed', error = ?, updated_at = ?
    where rowid in (
      select m.rowid from cloud_chat_messages m where m.state in ${OPEN_STATES} and m.updated_at < ?
        and not exists (select 1 from cloud_launch_messages lm where lm.launch_id = m.launch_id and lm.message_id = m.message_id and lm.state = 'delivered')
      limit ?
    )
  `).bind("This message waited more than a day and wasn't sent. Send it again.", now, now - CLOUD_CHAT_MESSAGE_TTL_MS, CRON_BATCH).run();
  const pruned = await env.DB.prepare(`
    delete from cloud_chat_messages where rowid in (
      select rowid from cloud_chat_messages where state in ('delivered', 'failed', 'cancelled') and updated_at < ? limit ?
    )
  `).bind(now - CLOUD_CHAT_MESSAGE_PRUNE_MS, CRON_BATCH).run();
  const counts = { expired: expired.meta?.changes ?? 0, pruned: pruned.meta?.changes ?? 0, launchSettled };
  if (counts.expired || counts.pruned || counts.launchSettled) logCloud("cloud.chat_messages_swept", counts);
  return counts;
}
