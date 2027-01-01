/**
 * Chats talking across the walls of one chat service: a personal chat that
 * starts a child in a project, a chat in project A that starts one in project
 * B, and an agent on another machine that starts one here (or here, there).
 *
 * The chat service reports a finished child turn to its parent itself when the
 * parent is in the same service. When it is not, it hands the completion to
 * this router (`setExternalParentRouter`), which:
 *
 * 1. queues it in a durable outbox (survives a brain restart),
 * 2. delivers it — into another scope on this machine, or over the agents'
 *    machine bridge to the machine the parent runs on — with backoff from 30 s
 *    to 5 min, and
 * 3. gives up after 24 h, leaving a notice on the child.
 *
 * Only parents the brain recorded are routed (`rememberExternalChat`): a chat
 * in another scope that asked for this child, or a caller on another machine.
 * Any other missing parent is simply gone, as it was before, and booting every
 * project to look for it is never worth it.
 *
 * The receiving machine accepts a wake only for a child its own brain started
 * there, carrying the token it handed over then (`recordRemoteChild`), so no
 * other machine can inject turns into a chat by naming it. A repeat is
 * harmless: the parent transcript dedupes by the child's turn id.
 */
import { isBotAskChildSessionId } from "../../../../desktop/src/main/services/chat/botAskRelay";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { CLOUD_CHAT_MESSAGE_PRUNE_MS } from "../../../../account-directory/src/cloud/contract";
import type { AdeRuntime } from "../../bootstrap";
import {
  ChildCardNotWaitingError,
  childWakeToken,
  externalChatContext,
  forwardedParentWakeToken,
  hostMessageWake,
  isChildCardNotWaitingError,
  isHostForwardChildSessionId,
  LOCAL_HOST_MESSAGE_TEXT_MAX,
  LOCAL_HOST_MESSAGE_TURN_ID,
  movedChatOfDeletedCopy,
  readExternalChatScope,
  readExternalParentWake,
  leadReportModeOf,
  rememberExternalChat,
  routePastDeletedCopy,
  sameExternalChatScope,
  spawnDeliveryKey,
  type ExternalChatScope,
  type ExternalChildPendingInputEvent,
  type ExternalParentRouter,
  type ExternalParentWake,
  type ExternalParentWakePayload,
  type ExternalWakeDeliveryResult,
  type ExternalWakeUndeliveredReason,
  type MovedParentGrant,
} from "../../../../desktop/src/main/services/chat/externalChats";
import { chatLivenessReader } from "../../../../desktop/src/main/services/prs/prMergeAutoSettlementService";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { cutTextAtCodePoint } from "../../../../desktop/src/shared/codePointText";
import { isChatMoveInFlightError, isMovedAwayChatError } from "../../../../desktop/src/shared/crossMachineMoveLock";
import {
  buildTerminalWatchWakeMessage,
  isSafeTerminalWatchId,
  readRemoteTerminalWatchWakePayload,
  sanitizeTerminalWatchTitle,
  type RemoteTerminalWatchWakePayload,
  type TerminalListWatchesArgs,
  type TerminalUnwatchArgs,
  type TerminalWatchStopReason,
  type TerminalWatchSummary,
} from "../../../../desktop/src/shared/terminalWatch";
import { sanitizeAnswersForTranscript } from "../../../../desktop/src/shared/pendingInputAnswers";
import { pendingInputRequestOutlivesItsTurn } from "../../../../desktop/src/shared/chatPendingInputRetention";
import { createFileVersionTracker, setAsideCorruptFile, writeFileAtomic } from "../../../../desktop/src/main/services/state/durableFile";
import { withSyncFileLock } from "../../../../desktop/src/main/services/state/syncFileLock";
import { resolveReadableHistoryPath } from "../../../../desktop/src/main/services/storage/historyCompression";
import { resolveAdeLayout } from "../../../../desktop/src/shared/adeLayout";
import { samePathOnPlatform } from "../../../../desktop/src/shared/pathContainment";
import { parseForeignCallerSessionId } from "../../../../desktop/src/shared/runtimeClientNames";
import type { PermissionLevel } from "../../../../desktop/src/shared/permissionLadder";
import type { AgentChatRespondToInputArgs } from "../../../../desktop/src/shared/types";
import { ensurePrivateDirectory } from "../../lib/trustedWindowsTools";
import type { MachineCallScope } from "../account/agentMachineBridge";
import { remoteActionResult } from "../account/agentRemoteRpc";
import { MachineNotFoundError, errorMessage, isRecord } from "../account/machineBridge";
import { withScopeSnapshot } from "../projects/scopeSnapshot";
import { parentSessionLookup } from "../account/remoteWorkCopyDelete";
import { isCloudLaunchAlreadyStartedError } from "./cloudLaunchCancel";
import {
  createRemoteCardSender,
  readRemoteCard,
  readRemoteCardAnswer,
  REPEAT_OPEN_MS as REMOTE_CARD_REPEAT_OPEN_MS,
  type RemoteCardAnswerPayload,
  type RemoteCardPayload,
} from "./remoteChildCards";
import { isPassedOnCard, mirroredChildCardItemId } from "../../../../desktop/src/main/services/chat/scoutMirroredChildCards";

/** What one machine sends another to wake a parent there. */
export type RemoteWakePayload = {
  /** The parent chat, as the receiving machine knows it (its own local id). */
  parentChatSessionId: string;
  /** The token the receiving machine handed over when it started the child. */
  wakeToken: string;
  /**
   * `giveUpAt` (ms), on a wake handed to the account's queue: past it the
   * receiver settles it failed instead of holding it. Inside `wake` because the
   * account server keeps only these three fields and stores `wake` as it is;
   * a receiver that predates it reads past it.
   */
  wake: ExternalParentWakePayload;
  /** The child's machine, for a parent that started it before that machine existed (a DAEX Cloud launch). */
  fromMachineKey?: string;
};

/** What one machine sends another to wake a chat watching a terminal there. */
export type RemoteTerminalWatchWakeEnvelope = {
  wakeToken: string;
  terminalWatch: RemoteTerminalWatchWakePayload;
};

type ProjectRecordLike = { projectId: string; rootPath: string };
type ScopeLike = { runtime: AdeRuntime };

export type CrossScopeChatsDeps = {
  projectRegistry: { list(): ProjectRecordLike[] };
  scopeRegistry: {
    get(projectId: string): Promise<ScopeLike>;
    getIfBooted(projectId: string, until?: AbortSignal): Promise<ScopeLike> | null;
    retainIfCurrent?(projectId: string, scope: ScopeLike): boolean;
    /** A project refused as too slow to open: its folder is not read here. */
    isOpenBlocked(projectId: string): boolean;
  };
  personalChatScope: {
    stateRoot?: string;
    runtimeForDelivery(): Promise<AdeRuntime>;
    peekRuntime(): Promise<AdeRuntime> | null;
  } | null;
  /** The DAEX Scouts scope (`services/bots/botScope.ts`): scope `{ kind: "bots" }`. */
  botsScope?: {
    stateRoot: string;
    runtimeForDelivery(): Promise<AdeRuntime>;
    peekRuntime(): Promise<AdeRuntime> | null;
  } | null;
  /** Deliver to another machine; absent on a brain with no machine bridge. */
  deliverRemote?: ((machineKey: string, payload: RemoteWakePayload) => Promise<ExternalWakeDeliveryResult>) | null;
  /** Send a child's card, or the person's answer to one, to another machine (`remoteChildCards.ts`). */
  deliverRemoteCard?: ((machineKey: string, payload: RemoteCardPayload | RemoteCardAnswerPayload) => Promise<ExternalWakeDeliveryResult>) | null;
  /** Deliver a structured terminal watch wake to another machine over `machines.deliverWake`. */
  deliverRemoteTerminalWatch?: ((machineKey: string, payload: RemoteTerminalWatchWakeEnvelope) => Promise<ExternalWakeDeliveryResult>) | null;
  /** This machine's account key, sent with each report; null before it has one. */
  thisMachineKey?: () => string | null;
  /** Runs one request on another machine for a chat here; never wakes a sleeping one. */
  callRemote?: ((input: {
    machineKey: string;
    scope: MachineCallScope;
    method: string;
    params: Record<string, unknown>;
    /** The chat the other machine knows the request by. */
    callerChatSessionId: string;
    /** The chat that owns the work now, when it was started under another id (a Lead that became a Scout). */
    ownerChatSessionId?: string;
  }) => Promise<unknown>) | null;
  /** Cancels an in-flight DAEX Cloud lane launch whose parent chat was deleted before the child started. */
  cancelCloudLaunch?: ((input: { launchId: string; parentChatSessionId: string }) => Promise<unknown>) | null;
  /** Notified when parent chats are deleted so uncommitted in-flight launch links can be discarded. */
  onDeleteParents?: ((parentSessionIds: readonly string[]) => void) | null;
  stateDir: string;
  /**
   * This brain's own endpoint. Brains that share one home each keep their own
   * outbox file under it, so none overwrites or delivers another's reports.
   */
  ownerId?: string | null;
  /**
   * This is the machine's own brain: it takes over the shared outbox file
   * that builds before per-brain files wrote. Other brains leave it alone.
   */
  adoptLegacyOutbox?: boolean;
  logger?: {
    info(event: string, meta?: Record<string, unknown>): void;
    warn(event: string, meta?: Record<string, unknown>): void;
  } | null;
  now?: () => number;
};

type OutboxTarget =
  /**
   * A parent on this machine. With `scope`, the parent is a chat in the
   * child's own scope, queued so its report survives a restart; that scope is
   * opened to deliver it, and a chat missing from it is gone.
   */
  | { kind: "local"; scope?: ExternalChatScope }
  | { kind: "remote"; machineKey: string; parentChatSessionId: string };

type OutboxEntry = {
  key: string;
  wake: ExternalParentWake;
  target: OutboxTarget;
  attempts: number;
  firstQueuedAt: number;
  nextAttemptAt: number;
  /** The copy here a moved chat left, which passed this report on: told if it never arrives. */
  forwardedFrom?: string;
  /**
   * The move's forwarding token, as it was when the report was queued: the
   * external chat store saves best effort, and a restart after a failed save
   * must not leave a queued forward with no token to carry.
   */
  forwardToken?: string;
  /**
   * When the account's queue took it (`handoffRemoteToCloudQueue`). The queue
   * delivers it from then on; it stays here only so a later rest, or an awake
   * computer's hourly ask (`askAboutHandedOffWakes`), can ask the account what
   * became of it, and is never tried or given up here.
   */
  handedOffAt?: number;
  /**
   * Its caller let go of its own copy once this outbox took it (a durable
   * forward, a same-machine report): never evicted to make room.
   */
  durable?: true;
};

type RemoteOutboxEntry = OutboxEntry & { target: Extract<OutboxTarget, { kind: "remote" }> };

type RemoteChildRecord = {
  parentChatSessionId: string;
  parentScope: ExternalChatScope | null;
  childSessionId: string;
  /** Null for a DAEX Cloud launch until its computer exists (`bindRemoteChild`). */
  machineKey: string | null;
  machineName: string;
  /** On a computer DAEX Cloud made for it: found by its id alone, and the computer's name can change with its lane. */
  cloud?: true;
  /** Still provisioning on DAEX Cloud before its agent starts; cleared once started or cancelled. */
  provisioning?: true;
  /** A peer: its reports never wake the parent. */
  peer?: true;
  /** It has not reported its end yet: started, or its last report was only progress (`countActiveRemoteChildren`). */
  working?: true;
  /** Chats it reported to before (`rebindRemoteChildrenParent`): its machine still names the one it was started by. */
  formerParents?: string[];
  wakeToken: string;
  /** When this token was recorded: the newest recording of a key wins a merge (`mergeUsedRecords`). */
  recordedAt: number;
  /** When it was recorded, or last reported here. */
  usedAt: number;
};

/** An open card in a parent here. `childMachineKey`: its child runs on that machine, where the answer goes. */
type ActiveMirroredCard = Extract<ExternalChildPendingInputEvent, { kind: "open" }> & {
  childMachineKey?: string;
  /** Host clock timestamp when this open card was first tracked here. */
  openedAt: number;
  /** Host clock timestamp when this open card was last opened or refreshed by a child repeat push. */
  lastSeenAt: number;
  /** Booted runtime where a live coordinator parent (Lead/Scout) last accepted this open card. */
  shownRuntime?: WeakRef<AdeRuntime>;
};

type MovedParentGrantRecord = {
  parentChatSessionId: string;
  parentScope: ExternalChatScope | null;
  sourceMachineKey: string;
  sourceMachineName: string;
  wakeToken: string;
  /** As on `RemoteChildRecord`. */
  recordedAt: number;
  usedAt: number;
};

type DeletedParentRecord = {
  parentSessionId: string;
  deletedAt: number;
  /** Present once healed; covers `deletedAt` when `clearedAt >= deletedAt`. */
  clearedAt?: number;
};

export type CloudQueueWakeHandoffTarget = {
  machineKey: string;
  parentChatSessionId: string;
  messageId: string;
  payload: RemoteWakePayload;
};

/**
 * What the account said about a wake handed to its queue. Sending the same
 * message id again stores nothing new and wakes nothing: the account answers
 * with the message it keeps, which is how a later ask learns its fate.
 */
export type CloudQueueWakeHandoffResult =
  /** Taken, and the answer said no more (no message state): forgotten here, as before. */
  | "queued"
  /** Taken and not delivered yet: kept here, and asked about again (the next rest, or hourly while awake). */
  | "held"
  /** The account's copy reached the parent. */
  | "delivered"
  /** The account's copy will never arrive (refused, the chat gone, or it waited too long): the receiver's reason. */
  | { undelivered: ExternalWakeUndeliveredReason }
  | "not_cloud"
  | "failed";

type CloudQueueEnqueue = (target: CloudQueueWakeHandoffTarget) => Promise<CloudQueueWakeHandoffResult>;

const FIRST_RETRY_MS = 30_000;
const MAX_RETRY_MS = 5 * 60_000;
const GIVE_UP_AFTER_MS = 24 * 60 * 60_000;
/**
 * How long after it was first queued a wake the account's queue holds is
 * still asked about. The account settles an open message within about a day
 * (the receiver fails it at its give-up time, and the account expires one
 * left open), then keeps the settled one this long after it settled
 * (`CLOUD_CHAT_MESSAGE_PRUNE_MS`). The account's copy was made at hand-off,
 * after the wake was first queued here, so within this window it is always
 * still there: asking again (the same message id) is answered with it, and
 * never queues or wakes a second copy. A sender back after days still learns
 * what became of it.
 */
const CLOUD_QUEUE_ASK_WINDOW_MS = CLOUD_CHAT_MESSAGE_PRUNE_MS;
/**
 * The longest one request to the account's queue may hold up a pass. A pass
 * has a budget (a rest's deadline, a minute while awake), and one stalled
 * request must not spend it all: the wakes behind it would never be asked.
 * One cut short is asked again (the same message id) on a later pass.
 */
const CLOUD_QUEUE_REQUEST_MAX_MS = 15_000;
/** How long the person waits for an answer to a card on another machine to be taken there. */
const CARD_ANSWER_MAX_MS = 45_000;
/** How long the child's machine holds that answer's reply: one still running then is `pending`. */
const CARD_ANSWER_TAKEN_MS = 10_000;
/** How long a queued same-machine delivery may keep a cloud computer awake. */
const LOCAL_DELIVERY_HOLD_MS = 10 * 60_000;
const PUMP_INTERVAL_MS = 30_000;
const MAX_OUTBOX = 1_000;
const OUTBOX_PREFIX = "external-parent-wakes";
/**
 * A child started on another machine is forgotten after a month without a
 * report, the same rule that machine keeps for its token: never by count, so
 * a busy parent machine cannot push out a child that is still working.
 */
const REMOTE_CHILD_UNUSED_MS = 30 * 24 * 60 * 60_000;
/**
 * How long a child that says nothing still counts as working: its own machine
 * gives up a report after this long, so one silent longer may never say it ended.
 */
const REMOTE_CHILD_WORKING_MS = GIVE_UP_AFTER_MS;
/** How stale a report's timestamp may get before it is persisted. */
const REMOTE_CHILD_TOUCH_MS = 60 * 60_000;
/**
 * How long a remote mirrored card may go without a repeat-open heartbeat from
 * the child (`REMOTE_CARD_REPEAT_OPEN_MS`) before a later turn completion on a
 * different `childTurnId` treats it as stale after a child restart.
 */
const STALE_REMOTE_CARD_MS = REMOTE_CARD_REPEAT_OPEN_MS + 60_000;
/** Cap on remembered parent-rebind targets for in-flight outbox wake redirection. */
const MAX_REBOUND_PARENTS = 256;
/** Unretired remote watches survive sleep/weekends this long past `expiresAt` so `watch_lost` still fires. */
const REMOTE_TERMINAL_WATCH_STALE_ACTIVE_MS = 7 * 24 * 60 * 60_000;
/**
 * Retired remote terminal watch grants stay as tombstones strictly longer than
 * `STALE_ACTIVE_MS` (anchored at `max(retiredAtMs, expiresAtMs)`) so a stale
 * brain can never revive a stopped watch after tombstone pruning.
 */
const REMOTE_TERMINAL_WATCH_TOMBSTONE_MS = 8 * 24 * 60 * 60_000;
/** Cross-brain in-flight delivery reservation lease (recovers automatically if a brain dies mid-delivery). */
const REMOTE_TERMINAL_WATCH_IN_FLIGHT_LEASE_MS = 30_000;
/** Abandoned sibling final-wake outboxes untouched longer than this (> MAX_RETRY_MS) are adopted while still deliverable. */
const REMOTE_TERMINAL_WATCH_ORPHAN_ADOPT_MS = 10 * 60_000;
/** Caller-side per-grant rate limit for remote terminal watches (matches local `WAKES_PER_HOUR`). */
const REMOTE_TERMINAL_WATCH_WAKES_PER_HOUR = 20;
/** Grace window past a remote watch's `expiresAt` before the caller synthesizes a `watch_lost` wake. */
const REMOTE_TERMINAL_WATCH_GRACE_MS = 60_000;
/** Unfinalized provisional grants older than this (e.g. crash mid-arm) are quietly retired. */
const REMOTE_TERMINAL_WATCH_PROVISIONAL_TTL_MS = 10 * 60_000;
const REMOTE_TERMINAL_WATCH_FINAL_OUTBOX_PREFIX = "remote-terminal-watch-final-wakes";
const REMOTE_TERMINAL_WATCH_COMMIT_PREFIX = "remote-terminal-watch-commit-";
const MAX_REMOTE_TERMINAL_WATCH_FINAL_OUTBOX = 256;

export type RemoteTerminalWatchGrantRecord = {
  grantId: string;
  watchId: string | null;
  wakeToken: string;
  callerChatSessionId: string;
  /** The chat session id that originally armed the watch on the target (immutable across rebinds). */
  armedCallerChatSessionId: string;
  callerScope: ExternalChatScope | null;
  formerCallers?: string[];
  machineKey: string;
  machineName: string;
  projectId: string | null;
  projectName?: string | null;
  projectRootPath?: string | null;
  terminalId: string;
  /** True when armed via `--pty` so the resolved `terminalId` is not known until finalization. */
  armedByPtyId?: true;
  terminalTitle: string;
  match: string | null;
  armedBy: "agent" | "user";
  /** Monotonic ordering across arms so same-millisecond replacements resolve deterministically. */
  armOrder: number;
  startedAtMs: number;
  expiresAtMs: number;
  lastSeq: number;
  wakeCount: number;
  lastWokeAtMs: number | null;
  wakeTimesMs: number[];
  bytesSeen: number;
  retiredAtMs: number | null;
  stopReason: TerminalWatchStopReason | null;
  /** Cross-brain delivery lease fields to prevent two brains from delivering the same seq or watch_lost. */
  inFlightOwner?: string | null;
  inFlightSeq?: number | null;
  inFlightKind?: "wake" | "watch_lost" | null;
  inFlightAtMs?: number | null;
  updatedAtMs: number;
};

type RemoteTerminalWatchFinalOutboxEntry = {
  key: string;
  machineKey: string;
  wakeToken: string;
  payload: RemoteTerminalWatchWakePayload;
  attempts: number;
  firstQueuedAt: number;
  nextAttemptAt: number;
};

type RemoteTerminalWatchCommitJournalEntry =
  | {
      kind: "wake";
      grantId: string;
      seq: number;
      at: number;
      watchId: string;
      terminalId: string;
      terminalTitle: string;
      bytesSinceWake: number;
      finalReason: TerminalWatchStopReason | null;
      callerChatSessionId: string;
      callerScope: ExternalChatScope | null;
    }
  | {
      kind: "watch_lost";
      grantId: string;
      at: number;
    };

function readRemoteTerminalWatchCommitJournalEntry(value: unknown): RemoteTerminalWatchCommitJournalEntry | null {
  const record = asRecord(value);
  if (!record) return null;
  const grantId = typeof record.grantId === "string" ? record.grantId.trim() : "";
  const at = typeof record.at === "number" && Number.isFinite(record.at) ? record.at : 0;
  if (!grantId || at <= 0) return null;
  if (record.kind === "watch_lost") {
    return { kind: "watch_lost", grantId, at };
  }
  if (record.kind === "wake") {
    const seq = typeof record.seq === "number" && Number.isInteger(record.seq) && record.seq > 0 ? record.seq : 0;
    const watchId = typeof record.watchId === "string" ? record.watchId.trim() : "";
    const terminalId = typeof record.terminalId === "string" ? record.terminalId.trim() : "";
    const terminalTitle = typeof record.terminalTitle === "string" ? record.terminalTitle : "Terminal";
    const bytesSinceWake = typeof record.bytesSinceWake === "number" && Number.isFinite(record.bytesSinceWake) && record.bytesSinceWake >= 0
      ? record.bytesSinceWake
      : 0;
    const finalReason = typeof record.finalReason === "string" && record.finalReason.trim()
      ? record.finalReason.trim() as TerminalWatchStopReason
      : null;
    const callerChatSessionId = typeof record.callerChatSessionId === "string" ? record.callerChatSessionId.trim() : "";
    const callerScope = readExternalChatScope(record.callerScope);
    if (!seq || !watchId || !terminalId) return null;
    return {
      kind: "wake",
      grantId,
      seq,
      at,
      watchId,
      terminalId,
      terminalTitle,
      bytesSinceWake,
      finalReason,
      callerChatSessionId,
      callerScope,
    };
  }
  return null;
}

function readSharedJsonObject(filePath: string): Record<string, unknown> | "enoent" | "unreadable" | "corrupt" {
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "ENOENT" ? "enoent" : "unreadable";
  }
  try {
    const raw = JSON.parse(text) as unknown;
    return isRecord(raw) ? raw : "corrupt";
  } catch {
    return "corrupt";
  }
}

function readJsonArray(filePath: string): unknown[] {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

/**
 * A file every brain on the home writes, read to merge in: none when it does
 * not exist yet. `unreadable` when it exists but could not be read (the
 * caller leaves it as it is rather than replace another brain's records with
 * its own alone); `corrupt` when it reads but does not parse (damaged for
 * good: the caller sets it aside and writes a fresh one).
 */
function readSharedJsonArray(filePath: string): unknown[] | "unreadable" | "corrupt" {
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "ENOENT" ? [] : "unreadable";
  }
  try {
    const raw = JSON.parse(text) as unknown;
    return Array.isArray(raw) ? raw : "corrupt";
  } catch {
    return "corrupt";
  }
}

/** `work`'s answer, or `fallback()`'s once `ms` pass without one; `work` is not stopped. */
function answerWithin<T>(work: Promise<T>, ms: number, fallback: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback()), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function readOutboxEntry(value: unknown): OutboxEntry | null {
  const record = asRecord(value);
  const wakeRecord = asRecord(record?.wake);
  const target = asRecord(record?.target);
  if (!record || !wakeRecord || !target || typeof record.key !== "string") return null;
  const read = readExternalParentWake(wakeRecord);
  // A host message queued here alone (held while its chat's move was sent)
  // was never cut to the wire's limit: this file is ours, so it reads back whole.
  const wake = read && read.spawnCompletion.childTurnId === LOCAL_HOST_MESSAGE_TURN_ID && typeof wakeRecord.wakeText === "string"
    ? { ...read, wakeText: cutTextAtCodePoint(wakeRecord.wakeText, LOCAL_HOST_MESSAGE_TEXT_MAX) }
    : read;
  const parentSessionId = typeof wakeRecord.parentSessionId === "string" ? wakeRecord.parentSessionId : "";
  const childProjectRoot = typeof wakeRecord.childProjectRoot === "string" ? wakeRecord.childProjectRoot : "";
  if (!wake || !parentSessionId) return null;
  let outboxTarget: OutboxTarget;
  if (target.kind === "local") {
    const scope = readExternalChatScope(target.scope);
    outboxTarget = scope ? { kind: "local", scope } : { kind: "local" };
  } else if (target.kind === "remote" && typeof target.machineKey === "string" && typeof target.parentChatSessionId === "string") {
    outboxTarget = { kind: "remote", machineKey: target.machineKey, parentChatSessionId: target.parentChatSessionId };
  } else {
    return null;
  }
  const number = (key: string): number => (typeof record[key] === "number" ? record[key] as number : 0);
  return {
    key: record.key,
    wake: { ...wake, parentSessionId, childProjectRoot },
    target: outboxTarget,
    attempts: number("attempts"),
    firstQueuedAt: number("firstQueuedAt"),
    nextAttemptAt: number("nextAttemptAt"),
    ...(typeof record.forwardedFrom === "string" && record.forwardedFrom ? { forwardedFrom: record.forwardedFrom } : {}),
    ...(record.durable === true ? { durable: true as const } : {}),
    ...(typeof record.forwardToken === "string" && record.forwardToken ? { forwardToken: record.forwardToken } : {}),
    ...(typeof record.handedOffAt === "number" ? { handedOffAt: record.handedOffAt } : {}),
  };
}

function readRemoteChild(value: unknown): RemoteChildRecord | null {
  const record = asRecord(value);
  if (!record) return null;
  const text = (key: string): string | null => (typeof record[key] === "string" && record[key] ? record[key] as string : null);
  const parentChatSessionId = text("parentChatSessionId");
  const childSessionId = text("childSessionId");
  const machineKey = text("machineKey");
  const cloud = record.cloud === true;
  const wakeToken = text("wakeToken");
  if (!parentChatSessionId || !childSessionId || (!machineKey && !cloud) || !wakeToken) return null;
  // Older stores named it `createdAt`.
  const usedAt = typeof record.usedAt === "number" ? record.usedAt : typeof record.createdAt === "number" ? record.createdAt : 0;
  const formerParents = Array.isArray(record.formerParents)
    ? record.formerParents.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  return {
    parentChatSessionId,
    parentScope: readExternalChatScope(record.parentScope),
    childSessionId,
    machineKey,
    machineName: text("machineName") ?? machineKey ?? BRAND.CLOUD_NAME,
    ...(cloud ? { cloud: true as const } : {}),
    ...(record.provisioning === true ? { provisioning: true as const } : {}),
    ...(record.peer === true ? { peer: true as const } : {}),
    ...(record.working === true ? { working: true as const } : {}),
    ...(formerParents.length ? { formerParents } : {}),
    wakeToken,
    // Older stores kept none: their last use stands in, as their merge went by it.
    recordedAt: typeof record.recordedAt === "number" ? record.recordedAt : usedAt,
    usedAt,
  };
}

function readMovedParentGrant(value: unknown): MovedParentGrantRecord | null {
  const record = asRecord(value);
  if (!record) return null;
  const text = (key: string): string | null => (typeof record[key] === "string" && record[key] ? record[key] as string : null);
  const parentChatSessionId = text("parentChatSessionId");
  const sourceMachineKey = text("sourceMachineKey");
  const wakeToken = text("wakeToken");
  if (!parentChatSessionId || !sourceMachineKey || !wakeToken) return null;
  const usedAt = typeof record.usedAt === "number" ? record.usedAt : 0;
  return {
    parentChatSessionId,
    parentScope: readExternalChatScope(record.parentScope),
    sourceMachineKey,
    sourceMachineName: text("sourceMachineName") ?? sourceMachineKey,
    wakeToken,
    recordedAt: typeof record.recordedAt === "number" ? record.recordedAt : usedAt,
    usedAt,
  };
}

function readDeletedParent(value: unknown): DeletedParentRecord | null {
  const record = asRecord(value);
  if (!record) return null;
  const parentSessionId = typeof record.parentSessionId === "string" ? record.parentSessionId.trim() : "";
  const deletedAt = typeof record.deletedAt === "number" && Number.isFinite(record.deletedAt) ? record.deletedAt : null;
  const clearedAt = typeof record.clearedAt === "number" && Number.isFinite(record.clearedAt) ? record.clearedAt : undefined;
  if (!parentSessionId || deletedAt === null) return null;
  return clearedAt !== undefined && clearedAt >= deletedAt
    ? { parentSessionId, deletedAt, clearedAt }
    : { parentSessionId, deletedAt };
}

function deletedParentActivityAt(entry: { deletedAt: number; clearedAt?: number }): number {
  return entry.clearedAt !== undefined && entry.clearedAt > entry.deletedAt ? entry.clearedAt : entry.deletedAt;
}

function deletedParentEffectiveAt(entry: { deletedAt: number; clearedAt?: number; firstSeenAt: number }): number {
  const activityAt = deletedParentActivityAt(entry);
  return activityAt < entry.firstSeenAt ? activityAt : entry.firstSeenAt;
}

/** Whether a report naming `parentChatSessionId` is about this child: the chat it reports to now, or one it reported to before. */
function reportsTo(
  child: { parentChatSessionId: string; formerParents?: readonly string[] },
  parentChatSessionId: string,
): boolean {
  return child.parentChatSessionId === parentChatSessionId || child.formerParents?.includes(parentChatSessionId) === true;
}

function tokensMatch(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * One record per key from this brain's copy and the file's, none unused past
 * the age limit. The newest recording of a key wins (this brain's on a tie):
 * a brain still holding a token another brain has since replaced (the chat
 * moved here again, the child recorded anew) never writes the old one back
 * by using it. A use refreshes only a record with its own token. Records are
 * only ever replaced by a newer one or aged out, never deleted, so the merge
 * drops nothing another brain on the home still counts on.
 */
function mergeUsedRecords<T extends { wakeToken: string; recordedAt: number; usedAt: number }>(
  mine: readonly T[],
  onDisk: readonly T[],
  keyOf: (record: T) => string,
  at: number,
): T[] {
  const merged = new Map<string, T>();
  for (const record of [...onDisk, ...mine]) {
    const key = keyOf(record);
    const kept = merged.get(key);
    if (kept && kept.wakeToken === record.wakeToken) {
      // One token both copies hold: its latest recording and latest use both
      // stand. The rest comes from the later recording, so a child given a new
      // parent keeps it when a brain that has not read that yet uses the child.
      const newer = record.recordedAt === kept.recordedAt ? record.usedAt >= kept.usedAt : record.recordedAt > kept.recordedAt;
      merged.set(key, {
        ...(newer ? record : kept),
        recordedAt: Math.max(record.recordedAt, kept.recordedAt),
        usedAt: Math.max(record.usedAt, kept.usedAt),
      });
    } else if (!kept || record.recordedAt >= kept.recordedAt) {
      merged.set(key, record);
    }
  }
  // Aged out only once the newest recording is picked: an older token used
  // since never stands in for a newer one gone unused.
  return [...merged.values()].filter((record) => at - record.usedAt < REMOTE_CHILD_UNUSED_MS);
}

function readRemoteTerminalWatchGrant(value: unknown): RemoteTerminalWatchGrantRecord | null {
  const record = asRecord(value);
  if (!record) return null;
  const text = (key: string): string | null => (typeof record[key] === "string" && (record[key] as string).trim() ? (record[key] as string).trim() : null);
  const grantId = text("grantId");
  const wakeToken = text("wakeToken");
  const callerChatSessionId = text("callerChatSessionId");
  const machineKey = text("machineKey");
  if (!grantId || !wakeToken || !callerChatSessionId || !machineKey) return null;
  const startedAtMs = typeof record.startedAtMs === "number" && Number.isFinite(record.startedAtMs) ? record.startedAtMs : 0;
  const expiresAtMs = typeof record.expiresAtMs === "number" && Number.isFinite(record.expiresAtMs) ? record.expiresAtMs : startedAtMs;
  const updatedAtMs = typeof record.updatedAtMs === "number" && Number.isFinite(record.updatedAtMs) ? record.updatedAtMs : startedAtMs;
  const retiredAtMs = typeof record.retiredAtMs === "number" && Number.isFinite(record.retiredAtMs) ? record.retiredAtMs : null;
  const lastWokeAtMs = typeof record.lastWokeAtMs === "number" && Number.isFinite(record.lastWokeAtMs) ? record.lastWokeAtMs : null;
  const wakeTimesMs = Array.isArray(record.wakeTimesMs)
    ? record.wakeTimesMs.filter((ts): ts is number => typeof ts === "number" && Number.isFinite(ts)).slice(-30)
    : [];
  const formerCallers = Array.isArray(record.formerCallers)
    ? record.formerCallers.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
    : [];
  const inFlightAtMs = typeof record.inFlightAtMs === "number" && Number.isFinite(record.inFlightAtMs) ? record.inFlightAtMs : null;
  const inFlightSeq = typeof record.inFlightSeq === "number" && Number.isSafeInteger(record.inFlightSeq) && record.inFlightSeq >= 0 ? record.inFlightSeq : null;
  const inFlightKind = record.inFlightKind === "wake" || record.inFlightKind === "watch_lost" ? record.inFlightKind : null;
  const inFlightOwner = text("inFlightOwner");
  return {
    grantId,
    watchId: text("watchId"),
    wakeToken,
    callerChatSessionId,
    armedCallerChatSessionId: text("armedCallerChatSessionId") ?? formerCallers[0] ?? callerChatSessionId,
    callerScope: readExternalChatScope(record.callerScope),
    ...(formerCallers.length ? { formerCallers } : {}),
    machineKey,
    machineName: text("machineName") ?? machineKey,
    projectId: text("projectId"),
    ...(text("projectName") ? { projectName: text("projectName") } : {}),
    ...(text("projectRootPath") ? { projectRootPath: text("projectRootPath") } : {}),
    terminalId: text("terminalId") ?? "",
    ...(record.armedByPtyId === true ? { armedByPtyId: true as const } : {}),
    terminalTitle: sanitizeTerminalWatchTitle(record.terminalTitle),
    match: text("match"),
    armedBy: record.armedBy === "user" ? "user" : "agent",
    armOrder: typeof record.armOrder === "number" && Number.isSafeInteger(record.armOrder) && record.armOrder >= 0 ? record.armOrder : 0,
    startedAtMs,
    expiresAtMs,
    lastSeq: typeof record.lastSeq === "number" && Number.isSafeInteger(record.lastSeq) && record.lastSeq >= 0 ? record.lastSeq : 0,
    wakeCount: typeof record.wakeCount === "number" && Number.isSafeInteger(record.wakeCount) && record.wakeCount >= 0 ? record.wakeCount : 0,
    lastWokeAtMs,
    wakeTimesMs,
    bytesSeen: typeof record.bytesSeen === "number" && Number.isFinite(record.bytesSeen) && record.bytesSeen >= 0 ? record.bytesSeen : 0,
    retiredAtMs,
    stopReason: typeof record.stopReason === "string" && record.stopReason ? record.stopReason as TerminalWatchStopReason : null,
    ...(inFlightAtMs != null && inFlightKind ? { inFlightOwner, inFlightSeq, inFlightKind, inFlightAtMs } : {}),
    updatedAtMs,
  };
}

function mergeRemoteTerminalWatchGrants(
  mine: readonly RemoteTerminalWatchGrantRecord[],
  onDisk: readonly RemoteTerminalWatchGrantRecord[],
  at: number,
): RemoteTerminalWatchGrantRecord[] {
  const merged = new Map<string, RemoteTerminalWatchGrantRecord>();
  const hourAgo = at - 60 * 60_000;
  for (const record of [...onDisk, ...mine]) {
    const kept = merged.get(record.grantId);
    if (!kept) {
      merged.set(record.grantId, { ...record });
      continue;
    }
    const newer = record.updatedAtMs >= kept.updatedAtMs ? record : kept;
    const older = newer === record ? kept : record;
    // Retired ALWAYS wins over unretired so a concurrent brain never revives a stopped watch.
    // A concrete terminal final (`terminal_exited`/`expired`/`machine_restarted`) supersedes
    // a speculative `watch_lost` retirement once it arrives.
    const isConcreteFinal = (reason: TerminalWatchStopReason | null): boolean =>
      reason === "terminal_exited" || reason === "expired" || reason === "machine_restarted";
    let retiredAtMs: number | null = null;
    let stopReason: TerminalWatchStopReason | null = null;
    if (kept.retiredAtMs != null && record.retiredAtMs != null) {
      retiredAtMs = Math.min(kept.retiredAtMs, record.retiredAtMs);
      if (kept.stopReason === "watch_lost" && isConcreteFinal(record.stopReason)) {
        stopReason = record.stopReason;
      } else if (record.stopReason === "watch_lost" && isConcreteFinal(kept.stopReason)) {
        stopReason = kept.stopReason;
      } else if (kept.retiredAtMs === record.retiredAtMs) {
        stopReason = newer.stopReason ?? older.stopReason;
      } else {
        stopReason = (kept.retiredAtMs < record.retiredAtMs ? kept.stopReason : record.stopReason) ?? newer.stopReason ?? older.stopReason;
      }
    } else if (kept.retiredAtMs != null) {
      retiredAtMs = kept.retiredAtMs;
      stopReason = kept.stopReason ?? newer.stopReason;
    } else if (record.retiredAtMs != null) {
      retiredAtMs = record.retiredAtMs;
      stopReason = record.stopReason ?? kept.stopReason;
    }
    const former = [...new Set([...(kept.formerCallers ?? []), ...(record.formerCallers ?? [])])];
    const keptRecentWakes = kept.wakeTimesMs.filter((ts) => ts > hourAgo);
    const recordRecentWakes = record.wakeTimesMs.filter((ts) => ts > hourAgo);
    // Keep the snapshot with more recorded wakes (never deduplicate by timestamp:
    // rapid wakes in the same ms must each count toward the 20/hr rate limit).
    const wakeTimesMs = (
      record.wakeCount !== kept.wakeCount
        ? (record.wakeCount > kept.wakeCount ? recordRecentWakes : keptRecentWakes)
        : (recordRecentWakes.length >= keptRecentWakes.length ? recordRecentWakes : keptRecentWakes)
    ).slice(-30);
    const lastWokeAtMs = kept.lastWokeAtMs == null
      ? record.lastWokeAtMs
      : record.lastWokeAtMs == null
        ? kept.lastWokeAtMs
        : Math.max(kept.lastWokeAtMs, record.lastWokeAtMs);
    const mergedLastSeq = Math.max(kept.lastSeq, record.lastSeq);
    const keepInFlight = newer.inFlightAtMs != null
      && newer.inFlightKind != null
      && !(newer.inFlightKind === "wake" && newer.inFlightSeq != null && mergedLastSeq >= newer.inFlightSeq)
      && !(newer.inFlightKind === "watch_lost" && retiredAtMs != null);
    const mergedRecord: RemoteTerminalWatchGrantRecord = {
      ...newer,
      armedCallerChatSessionId: kept.armedCallerChatSessionId || record.armedCallerChatSessionId,
      armOrder: Math.max(kept.armOrder, record.armOrder),
      watchId: newer.watchId ?? older.watchId,
      projectId: newer.projectId ?? older.projectId,
      ...(newer.projectName ?? older.projectName ? { projectName: newer.projectName ?? older.projectName } : {}),
      ...(newer.projectRootPath ?? older.projectRootPath ? { projectRootPath: newer.projectRootPath ?? older.projectRootPath } : {}),
      terminalId: newer.terminalId || older.terminalId,
      callerScope: newer.callerScope ?? older.callerScope,
      ...(former.length ? { formerCallers: former } : {}),
      lastSeq: mergedLastSeq,
      wakeCount: Math.max(kept.wakeCount, record.wakeCount),
      lastWokeAtMs,
      wakeTimesMs,
      bytesSeen: Math.max(kept.bytesSeen, record.bytesSeen),
      retiredAtMs,
      stopReason,
      updatedAtMs: Math.max(kept.updatedAtMs, record.updatedAtMs),
    };
    if (keepInFlight) {
      mergedRecord.inFlightOwner = newer.inFlightOwner ?? null;
      mergedRecord.inFlightSeq = newer.inFlightSeq ?? null;
      mergedRecord.inFlightKind = newer.inFlightKind ?? null;
      mergedRecord.inFlightAtMs = newer.inFlightAtMs ?? null;
    } else {
      delete mergedRecord.inFlightOwner;
      delete mergedRecord.inFlightSeq;
      delete mergedRecord.inFlightKind;
      delete mergedRecord.inFlightAtMs;
    }
    merged.set(record.grantId, mergedRecord);
  }
  return [...merged.values()].filter((record) => {
    if (record.retiredAtMs != null) {
      // Keep retired tombstones past max(retiredAtMs, expiresAtMs) + TOMBSTONE_MS
      // (strictly longer than STALE_ACTIVE_MS) so stale brains never revive stopped watches.
      return at < Math.max(record.retiredAtMs, record.expiresAtMs) + REMOTE_TERMINAL_WATCH_TOMBSTONE_MS;
    }
    // Keep unretired watches across weekends/sleeps so the watchdog still delivers `watch_lost`.
    return at < record.expiresAtMs + REMOTE_TERMINAL_WATCH_STALE_ACTIVE_MS;
  });
}

function readRemoteTerminalWatchFinalOutboxEntry(value: unknown): RemoteTerminalWatchFinalOutboxEntry | null {
  const record = asRecord(value);
  if (!record || typeof record.key !== "string" || !record.key) return null;
  const machineKey = typeof record.machineKey === "string" ? record.machineKey.trim() : "";
  const wakeToken = typeof record.wakeToken === "string" ? record.wakeToken.trim() : "";
  const payload = readRemoteTerminalWatchWakePayload(record.payload);
  if (!machineKey || !wakeToken || !payload || !payload.finalReason) return null;
  const num = (key: string): number => (typeof record[key] === "number" && Number.isFinite(record[key] as number) ? record[key] as number : 0);
  return {
    key: record.key,
    machineKey,
    wakeToken,
    payload,
    attempts: num("attempts"),
    firstQueuedAt: num("firstQueuedAt"),
    nextAttemptAt: num("nextAttemptAt"),
  };
}

export type CrossScopeChats = ReturnType<typeof createCrossScopeChats>;

export function createCrossScopeChats(deps: CrossScopeChatsDeps) {
  const now = deps.now ?? Date.now;
  const logger = deps.logger ?? null;
  // Brains that share one home each keep their own outbox file, named by
  // their endpoint: one writer per file, so no brain overwrites or takes
  // another's reports. Without an endpoint (embedded, tests) the shared name.
  const ownerId = deps.ownerId?.trim() || null;
  const outboxPath = path.join(
    deps.stateDir,
    ownerId ? `${OUTBOX_PREFIX}-${createHash("sha256").update(ownerId).digest("hex").slice(0, 16)}.json` : `${OUTBOX_PREFIX}.json`,
  );
  const childrenPath = path.join(deps.stateDir, "remote-children.json");
  const movedParentsPath = path.join(deps.stateDir, "moved-parent-grants.json");
  const deletedParentsPath = path.join(deps.stateDir, "deleted-parents.json");
  const remoteTerminalWatchesPath = path.join(deps.stateDir, "remote-terminal-watches.json");
  const remoteTerminalWatchFinalOutboxPath = path.join(
    deps.stateDir,
    ownerId
      ? `${REMOTE_TERMINAL_WATCH_FINAL_OUTBOX_PREFIX}-${createHash("sha256").update(ownerId).digest("hex").slice(0, 16)}.json`
      : `${REMOTE_TERMINAL_WATCH_FINAL_OUTBOX_PREFIX}.json`,
  );
  const readOutboxFile = (filePath: string): OutboxEntry[] =>
    readJsonArray(filePath).flatMap((entry) => readOutboxEntry(entry) ?? []);
  let outbox: OutboxEntry[] = readOutboxFile(outboxPath);
  /**
   * Take over reports nobody else will deliver: the shared file older builds
   * wrote (only the machine's own brain, the one those builds were), and the
   * file of a brain that has not written for the give-up age (it never came
   * back: a dev brain on its own socket, a renamed endpoint). A taken entry
   * still inside the give-up age is tried once more; one past it is given up
   * with the usual note, never delivered late (`pumpLane`). Returns the
   * files taken from; they are deleted only once this brain's file holds
   * their entries, so a restart in between loses nothing.
   */
  const adoptOrphanedOutboxes = (): string[] => {
    if (!ownerId) return [];
    let names: string[] = [];
    try {
      names = fs.readdirSync(deps.stateDir);
    } catch {
      return [];
    }
    const sources: string[] = [];
    const known = new Set(outbox.map((entry) => entry.key));
    for (const name of names) {
      if (!name.startsWith(OUTBOX_PREFIX) || !name.endsWith(".json")) continue;
      const filePath = path.join(deps.stateDir, name);
      if (filePath === outboxPath) continue;
      const legacy = name === `${OUTBOX_PREFIX}.json`;
      try {
        if (legacy ? !deps.adoptLegacyOutbox : now() - fs.statSync(filePath).mtimeMs < GIVE_UP_AFTER_MS) continue;
        const taken = readOutboxFile(filePath).filter((entry) => !known.has(entry.key));
        for (const entry of taken) known.add(entry.key);
        outbox.push(...taken);
        sources.push(filePath);
        if (taken.length) logger?.info("cross_scope_chats.outbox_adopted", { file: name, entries: taken.length });
      } catch (error) {
        logger?.warn("cross_scope_chats.outbox_adopt_failed", { file: name, error: errorMessage(error) });
      }
    }
    return sources;
  };
  const adoptedSources = adoptOrphanedOutboxes();
  let remoteChildren: RemoteChildRecord[] = readJsonArray(childrenPath)
    .flatMap((entry) => readRemoteChild(entry) ?? [])
    .filter((record) => now() - record.usedAt < REMOTE_CHILD_UNUSED_MS);
  let movedParentGrants: MovedParentGrantRecord[] = readJsonArray(movedParentsPath)
    .flatMap((entry) => readMovedParentGrant(entry) ?? [])
    .filter((record) => now() - record.usedAt < REMOTE_CHILD_UNUSED_MS);
  let remoteTerminalWatchGrants: RemoteTerminalWatchGrantRecord[] = readJsonArray(remoteTerminalWatchesPath)
    .flatMap((entry) => readRemoteTerminalWatchGrant(entry) ?? [])
    .filter((record) => (
      record.retiredAtMs != null
        ? now() < Math.max(record.retiredAtMs, record.expiresAtMs) + REMOTE_TERMINAL_WATCH_TOMBSTONE_MS
        : now() < record.expiresAtMs + REMOTE_TERMINAL_WATCH_STALE_ACTIVE_MS
    ));
  const readRemoteTerminalWatchFinalOutboxFile = (filePath: string): RemoteTerminalWatchFinalOutboxEntry[] =>
    readJsonArray(filePath).flatMap((entry) => readRemoteTerminalWatchFinalOutboxEntry(entry) ?? []);
  let remoteTerminalWatchFinalOutbox: RemoteTerminalWatchFinalOutboxEntry[] = readRemoteTerminalWatchFinalOutboxFile(remoteTerminalWatchFinalOutboxPath);
  const adoptOrphanedRemoteTerminalWatchFinalOutboxes = (): string[] => {
    if (!ownerId) return [];
    let names: string[] = [];
    try {
      names = fs.readdirSync(deps.stateDir);
    } catch {
      return [];
    }
    const sources: string[] = [];
    const known = new Set(remoteTerminalWatchFinalOutbox.map((entry) => entry.key));
    const at = now();
    for (const name of names) {
      if (!name.startsWith(REMOTE_TERMINAL_WATCH_FINAL_OUTBOX_PREFIX) || !name.endsWith(".json")) continue;
      const filePath = path.join(deps.stateDir, name);
      if (filePath === remoteTerminalWatchFinalOutboxPath) continue;
      const legacy = name === `${REMOTE_TERMINAL_WATCH_FINAL_OUTBOX_PREFIX}.json`;
      try {
        // A live brain retries every <= 5 min (MAX_RETRY_MS) updating mtime; untouched >= 10 min
        // means the previous endpoint is gone and we can still deliver its entries before 24h expiry.
        if (legacy ? !deps.adoptLegacyOutbox : at - fs.statSync(filePath).mtimeMs < REMOTE_TERMINAL_WATCH_ORPHAN_ADOPT_MS) continue;
        const parsed = readSharedJsonArray(filePath);
        if (parsed === "unreadable") {
          logger?.warn("cross_scope_chats.remote_terminal_watch_outbox_adopt_unreadable", { file: name });
          continue;
        }
        if (parsed === "corrupt") {
          const aside = setAsideCorruptFile(filePath, at);
          logger?.warn("cross_scope_chats.remote_terminal_watch_outbox_adopt_corrupt", { file: name, setAside: aside !== null });
          continue;
        }
        const taken = parsed
          .flatMap((entry) => readRemoteTerminalWatchFinalOutboxEntry(entry) ?? [])
          .filter((entry) => !known.has(entry.key) && at - entry.firstQueuedAt < GIVE_UP_AFTER_MS);
        for (const entry of taken) known.add(entry.key);
        remoteTerminalWatchFinalOutbox.push(...taken);
        sources.push(filePath);
        if (taken.length) logger?.info("cross_scope_chats.remote_terminal_watch_outbox_adopted", { file: name, entries: taken.length });
      } catch (error) {
        logger?.warn("cross_scope_chats.remote_terminal_watch_outbox_adopt_failed", { file: name, error: errorMessage(error) });
      }
    }
    if (remoteTerminalWatchFinalOutbox.length > MAX_REMOTE_TERMINAL_WATCH_FINAL_OUTBOX) {
      remoteTerminalWatchFinalOutbox = remoteTerminalWatchFinalOutbox.slice(-MAX_REMOTE_TERMINAL_WATCH_FINAL_OUTBOX);
    }
    return sources;
  };
  const adoptedFinalWatchSources = adoptOrphanedRemoteTerminalWatchFinalOutboxes();
  const remoteTerminalWatchFinalInFlight = new Set<string>();
  const remoteWatchGrantLocks = new Map<string, Promise<unknown>>();
  const withRemoteTerminalWatchGrantLock = <T>(grantId: string, fn: () => Promise<T>): Promise<T> => {
    const previous = remoteWatchGrantLocks.get(grantId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(fn);
    remoteWatchGrantLocks.set(grantId, next);
    const cleanup = () => {
      if (remoteWatchGrantLocks.get(grantId) === next) remoteWatchGrantLocks.delete(grantId);
    };
    void next.then(cleanup, cleanup);
    return next;
  };
  let stateDirSecured = false;
  /**
   * These files hold wake tokens, and a file mode protects nothing on Windows:
   * the folder's owner-only grant covers every file in it. A grant that fails
   * is logged and tried again with the next save, which still goes through: an
   * unsaved report would be lost.
   */
  const secureStateDir = (): void => {
    if (stateDirSecured) return;
    try {
      ensurePrivateDirectory(deps.stateDir);
      stateDirSecured = true;
    } catch (error) {
      logger?.warn("cross_scope_chats.state_dir_unsecured", { error: errorMessage(error) });
    }
  };
  /** False when the write failed (logged): the caller must not count on it being on disk. */
  const persistSerialized = (filePath: string, text: string, label: string): boolean => {
    secureStateDir();
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      writeFileAtomic(filePath, text, { mode: 0o600 });
      return true;
    } catch (error) {
      logger?.warn(`cross_scope_chats.${label}_save_failed`, { error: errorMessage(error) });
      return false;
    }
  };
  const persist = (filePath: string, value: unknown, label: string): boolean =>
    persistSerialized(filePath, JSON.stringify(value), label);
  /** An empty outbox leaves no file, so a brain gone quiet is never mistaken for one with reports. */
  const saveOutbox = (): boolean => {
    if (outbox.length === 0 && ownerId) {
      try {
        fs.rmSync(outboxPath, { force: true });
        return true;
      } catch (error) {
        logger?.warn("cross_scope_chats.outbox_save_failed", { error: errorMessage(error) });
        return false;
      }
    }
    return persist(outboxPath, outbox, "outbox");
  };
  if (adoptedSources.length && saveOutbox()) {
    for (const filePath of adoptedSources) {
      try {
        fs.rmSync(filePath, { force: true });
      } catch (error) {
        // Left behind: its entries are already in this brain's file, and a
        // repeat is deduped by key.
        logger?.warn("cross_scope_chats.outbox_adopt_cleanup_failed", { error: errorMessage(error) });
      }
    }
  }
  const forgetEntry = (key: string): void => {
    outbox = outbox.filter((candidate) => candidate.key !== key);
  };
  /** Over the cap, the oldest non-durable entries go first; a durable one (its caller let go of its copy) never. */
  const trimOutbox = (): void => {
    while (outbox.length > MAX_OUTBOX) {
      const index = outbox.findIndex((entry) => !entry.durable);
      if (index < 0) return;
      outbox = [...outbox.slice(0, index), ...outbox.slice(index + 1)];
    }
  };
  // Unlike the outbox, every brain on this home reads and writes these shared
  // files (children, moved-parent grants, deleted-parent tombstones): a write
  // merges the file in first, so it never drops a record another brain saved
  // since this one read it.
  const childKey = (record: RemoteChildRecord): string => record.childSessionId;
  const grantKey = (record: MovedParentGrantRecord): string => `${record.parentChatSessionId}\0${record.sourceMachineKey}`;
  /**
   * The file's records, for a merge. Null, merging nothing, when it is there
   * but could not be read. One that does not parse is set aside (kept beside
   * it, logged) and counts as empty, so this brain's records are written
   * fresh: left in place, it would refuse every brain's save for good.
   */
  const sharedRecordsOnDisk = (filePath: string, label: string, setAside: boolean): unknown[] | null => {
    const onDisk = readSharedJsonArray(filePath);
    if (onDisk === "unreadable") return null;
    if (onDisk !== "corrupt") return onDisk;
    // Only under the file's lock (a save): read without it, another brain may
    // have just written the file fresh, and this one would move that aside.
    if (!setAside) return null;
    const aside = setAsideCorruptFile(filePath, now());
    logger?.warn(`cross_scope_chats.${label}_file_corrupt`, { setAside: aside !== null });
    return aside ? [] : null;
  };
  /** False, merging nothing, when the file is there but could not be read. */
  const mergeChildrenFromDisk = (options?: { setAside?: boolean }): boolean => {
    const onDisk = sharedRecordsOnDisk(childrenPath, "children", options?.setAside === true);
    if (!onDisk) return false;
    remoteChildren = mergeUsedRecords(remoteChildren, onDisk.flatMap((entry) => readRemoteChild(entry) ?? []), childKey, now());
    return true;
  };
  const mergeGrantsFromDisk = (options?: { setAside?: boolean }): boolean => {
    const onDisk = sharedRecordsOnDisk(movedParentsPath, "moved_parents", options?.setAside === true);
    if (!onDisk) return false;
    movedParentGrants = mergeUsedRecords(movedParentGrants, onDisk.flatMap((entry) => readMovedParentGrant(entry) ?? []), grantKey, now());
    return true;
  };
  /**
   * The merge and the write under one lock (`<file>.lock`): two brains
   * recording at once would otherwise each write their own merge, and the
   * later one drop the record the earlier one added. False (logged), with the
   * file left as it is, when the lock was not taken in time or the file could
   * not be read: writing then would erase what another brain recorded. The
   * in-memory copy still serves, and the next save tries again.
   */
  const lockedSave = (
    filePath: string,
    merge: () => boolean,
    value: () => unknown,
    label: string,
    onSaved?: (writtenText: string) => void,
  ): boolean => {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    } catch {
      // The lock or the write reports it.
    }
    try {
      return withSyncFileLock(`${filePath}.lock`, () => {
        if (!merge()) {
          logger?.warn(`cross_scope_chats.${label}_save_failed`, { error: "the file could not be read, so it was left as it is" });
          return false;
        }
        const text = JSON.stringify(value());
        const ok = persistSerialized(filePath, text, label);
        if (ok) onSaved?.(text);
        return ok;
      }, { logger, event: `cross_scope_chats.${label}_lock_timeout`, strict: true });
    } catch (error) {
      logger?.warn(`cross_scope_chats.${label}_save_failed`, { error: errorMessage(error) });
      return false;
    }
  };
  const saveChildren = (): void => {
    lockedSave(childrenPath, () => mergeChildrenFromDisk({ setAside: true }), () => remoteChildren, "children");
  };
  /** False when it was not saved (logged; `lockedSave`). */
  const saveMovedParentGrants = (): boolean =>
    lockedSave(movedParentsPath, () => mergeGrantsFromDisk({ setAside: true }), () => movedParentGrants, "moved_parents");
  const commitJournalPath = (key: string): string =>
    path.join(
      deps.stateDir,
      `${REMOTE_TERMINAL_WATCH_COMMIT_PREFIX}${createHash("sha256").update(key).digest("hex").slice(0, 24)}.json`,
    );
  const writeRemoteTerminalWatchCommitJournal = (entry: RemoteTerminalWatchCommitJournalEntry): boolean => {
    const key = entry.kind === "wake" ? `wake:${entry.grantId}:${entry.seq}` : `lost:${entry.grantId}`;
    return persist(commitJournalPath(key), entry, "remote_terminal_watch_commit");
  };
  const foldRemoteTerminalWatchCommitJournals = (options?: { setAside?: boolean; collect?: string[] }): boolean => {
    let names: string[];
    try {
      names = fs.readdirSync(deps.stateDir);
    } catch (error) {
      return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
    }
    const at = now();
    let complete = true;
    const parsedEntries: Array<{ filePath: string; entry: RemoteTerminalWatchCommitJournalEntry }> = [];
    for (const name of names) {
      if (!name.startsWith(REMOTE_TERMINAL_WATCH_COMMIT_PREFIX) || !name.endsWith(".json")) continue;
      const filePath = path.join(deps.stateDir, name);
      const raw = readSharedJsonObject(filePath);
      if (raw === "enoent") continue;
      if (raw === "unreadable") {
        complete = false;
        continue;
      }
      if (raw === "corrupt") {
        if (options?.setAside) setAsideCorruptFile(filePath, at);
        continue;
      }
      const entry = readRemoteTerminalWatchCommitJournalEntry(raw);
      if (!entry) {
        if (options?.setAside) setAsideCorruptFile(filePath, at);
        continue;
      }
      parsedEntries.push({ filePath, entry });
    }
    // Abort the entire fold if any journal file was temporarily unreadable so a
    // higher-sequence journal never advances `lastSeq` past an unreadable earlier
    // wake and permanently drops its wakeCount/bytesSeen accounting.
    if (!complete) return false;
    // Fold wake journals in deterministic ascending seq order (then watch_lost) so
    // hash-named filenames never skip earlier wakes' counts/bytes/rate-limit entries.
    parsedEntries.sort((a, b) => {
      if (a.entry.kind !== b.entry.kind) return a.entry.kind === "wake" ? -1 : 1;
      if (a.entry.kind === "wake" && b.entry.kind === "wake") {
        if (a.entry.seq !== b.entry.seq) return a.entry.seq - b.entry.seq;
      }
      return a.entry.at - b.entry.at;
    });
    for (const { filePath, entry } of parsedEntries) {
      const grant = remoteTerminalWatchGrants.find((candidate) => candidate.grantId === entry.grantId);
      if (!grant) {
        if (at - entry.at > REMOTE_TERMINAL_WATCH_TOMBSTONE_MS) options?.collect?.push(filePath);
        continue;
      }
      if (entry.kind === "wake") {
        if (entry.seq > grant.lastSeq) {
          const hourAgo = entry.at - 60 * 60_000;
          const liveRecentWakes = grant.wakeTimesMs.filter((ts) => ts > hourAgo);
          if (entry.callerChatSessionId && grant.callerChatSessionId === entry.callerChatSessionId && entry.callerScope) {
            grant.callerScope = entry.callerScope;
          }
          grant.watchId ??= entry.watchId;
          if (grant.armedByPtyId || !grant.terminalId) grant.terminalId = entry.terminalId;
          grant.terminalTitle = sanitizeTerminalWatchTitle(entry.terminalTitle);
          grant.lastSeq = Math.max(grant.lastSeq, entry.seq);
          grant.wakeCount += 1;
          grant.lastWokeAtMs = Math.max(grant.lastWokeAtMs ?? 0, entry.at);
          grant.wakeTimesMs = [...liveRecentWakes, entry.at].slice(-30);
          grant.bytesSeen += entry.bytesSinceWake;
          if (entry.finalReason) {
            grant.retiredAtMs = grant.retiredAtMs ?? entry.at;
            grant.stopReason = entry.finalReason;
          }
          if (grant.inFlightSeq === entry.seq || grant.retiredAtMs != null) {
            delete grant.inFlightOwner;
            delete grant.inFlightKind;
            delete grant.inFlightSeq;
            delete grant.inFlightAtMs;
          }
          grant.updatedAtMs = Math.max(entry.at, grant.updatedAtMs + 1);
        }
        options?.collect?.push(filePath);
      } else {
        if (grant.retiredAtMs == null) {
          grant.retiredAtMs = entry.at;
          grant.stopReason = "watch_lost";
          delete grant.inFlightOwner;
          delete grant.inFlightKind;
          delete grant.inFlightSeq;
          delete grant.inFlightAtMs;
          grant.updatedAtMs = Math.max(entry.at, grant.updatedAtMs + 1);
        }
        options?.collect?.push(filePath);
      }
    }
    return complete;
  };
  const mergeRemoteTerminalWatchGrantsFromDisk = (options?: { setAside?: boolean; collectJournals?: string[] }): boolean => {
    const onDisk = sharedRecordsOnDisk(remoteTerminalWatchesPath, "remote_terminal_watches", options?.setAside === true);
    if (!onDisk) return false;
    remoteTerminalWatchGrants = mergeRemoteTerminalWatchGrants(
      remoteTerminalWatchGrants,
      onDisk.flatMap((entry) => readRemoteTerminalWatchGrant(entry) ?? []),
      now(),
    );
    return foldRemoteTerminalWatchCommitJournals({ setAside: options?.setAside, collect: options?.collectJournals });
  };
  let remoteTerminalWatchesDirty = false;
  let lastOrphanFinalOutboxScanAtMs = now();
  const withRemoteWatchGrantsLock = <T>(
    mutate: () => { save: boolean; result: T; onPersistFailed?: () => void },
  ): { ok: true; saved: boolean; result: T } | { ok: false } => {
    try {
      fs.mkdirSync(path.dirname(remoteTerminalWatchesPath), { recursive: true, mode: 0o700 });
    } catch {
      // The lock or the write reports it.
    }
    try {
      return withSyncFileLock(`${remoteTerminalWatchesPath}.lock`, () => {
        const appliedJournals: string[] = [];
        if (!mergeRemoteTerminalWatchGrantsFromDisk({ setAside: true, collectJournals: appliedJournals })) {
          logger?.warn("cross_scope_chats.remote_terminal_watches_save_failed", { error: "the file could not be read, so it was left as it is" });
          return { ok: false as const };
        }
        const { save, result, onPersistFailed } = mutate();
        if (!save && appliedJournals.length === 0) return { ok: true as const, saved: false, result };
        const persisted = persist(remoteTerminalWatchesPath, remoteTerminalWatchGrants, "remote_terminal_watches");
        if (persisted) {
          remoteTerminalWatchesDirty = false;
          for (const journalPath of appliedJournals) {
            try {
              fs.rmSync(journalPath, { force: true });
            } catch {
              // Best-effort cleanup; next save retries idempotently.
            }
          }
        } else if (save && onPersistFailed) {
          onPersistFailed();
        } else {
          remoteTerminalWatchesDirty = true;
        }
        return { ok: true as const, saved: persisted, result };
      }, { logger, event: "cross_scope_chats.remote_terminal_watches_lock_timeout", strict: true });
    } catch (error) {
      logger?.warn("cross_scope_chats.remote_terminal_watches_save_failed", { error: errorMessage(error) });
      return { ok: false };
    }
  };
  const saveRemoteTerminalWatchGrants = (): boolean => {
    const res = withRemoteWatchGrantsLock(() => ({ save: true, result: true }));
    if (res.ok && res.saved) return true;
    remoteTerminalWatchesDirty = true;
    return false;
  };
  const saveRemoteTerminalWatchFinalOutbox = (): boolean => {
    if (remoteTerminalWatchFinalOutbox.length === 0 && ownerId) {
      try {
        fs.rmSync(remoteTerminalWatchFinalOutboxPath, { force: true });
        return true;
      } catch (error) {
        logger?.warn("cross_scope_chats.remote_terminal_watch_outbox_save_failed", { error: errorMessage(error) });
        return false;
      }
    }
    return persist(remoteTerminalWatchFinalOutboxPath, remoteTerminalWatchFinalOutbox, "remote_terminal_watch_outbox");
  };
  const cleanupAdoptedFinalWatchSources = (sources: readonly string[]): void => {
    if (!sources.length) return;
    if (!saveRemoteTerminalWatchFinalOutbox()) return;
    for (const filePath of sources) {
      try {
        fs.rmSync(filePath, { force: true });
      } catch (error) {
        logger?.warn("cross_scope_chats.remote_terminal_watch_outbox_adopt_cleanup_failed", { error: errorMessage(error) });
      }
    }
  };
  cleanupAdoptedFinalWatchSources(adoptedFinalWatchSources);
  const rescanOrphanedRemoteTerminalWatchFinalOutboxes = (): void => {
    if (!ownerId) return;
    const at = now();
    if (at - lastOrphanFinalOutboxScanAtMs < PUMP_INTERVAL_MS) return;
    lastOrphanFinalOutboxScanAtMs = at;
    const sources = adoptOrphanedRemoteTerminalWatchFinalOutboxes();
    cleanupAdoptedFinalWatchSources(sources);
  };

  /**
   * Live mirrored child cards keyed by `parentSessionId\0childSessionId\0childItemId`.
   * Kept on the host-level router so a restarted parent runtime rebuilds its
   * queue and "Needs you" badge immediately from still-open child cards.
   */
  const activeMirroredCards = new Map<string, ActiveMirroredCard>();
  /** Mirrored card keys whose remote answer timed out into `"pending"` (waiting for the child's confirmation or turn end). */
  const pendingAnsweredMirroredCards = new Set<string>();
  const mirroredCardKey = (parentSessionId: string, childSessionId: string, childItemId: string): string =>
    `${parentSessionId}\0${childSessionId}\0${childItemId}`;
  const toMirrorOpenEvent = (card: ActiveMirroredCard): Extract<ExternalChildPendingInputEvent, { kind: "open" }> => {
    const { childMachineKey: _machine, openedAt: _opened, lastSeenAt: _seen, shownRuntime: _shown, ...event } = card;
    return event;
  };
  const deleteMirroredCard = (key: string): boolean => {
    pendingAnsweredMirroredCards.delete(key);
    return activeMirroredCards.delete(key);
  };
  const resolutionForResponse = (
    response: Pick<AgentChatRespondToInputArgs, "decision">,
  ): Extract<ExternalChildPendingInputEvent, { kind: "resolved" }>["resolution"] => {
    if (response.decision === "decline") return "declined";
    if (response.decision === "cancel") return "cancelled";
    return "accepted";
  };
  /**
   * Bounded parent-rebind history (`fromParentSessionId` -> new parent & scope)
   * so outbox wakes that were already in flight when `rebindRemoteChildrenParent`
   * ran redirect cleanly in `settle()` instead of dropping on `"parent_gone"`.
   */
  type ReboundParentRecord = {
    to: string;
    toScope: ExternalChatScope | null;
    movedChildIds: Set<string>;
    at: number;
  };
  const reboundParents = new Map<string, ReboundParentRecord>();
  const recordReboundParent = (
    from: string,
    to: string,
    toScope: ExternalChatScope | null,
    movedIds: ReadonlySet<string>,
  ): void => {
    const existing = reboundParents.get(from);
    const movedChildIds = existing ? new Set([...existing.movedChildIds, ...movedIds]) : new Set(movedIds);
    reboundParents.delete(from);
    reboundParents.set(from, { to, toScope, movedChildIds, at: now() });
    while (reboundParents.size > MAX_REBOUND_PARENTS) {
      const oldest = reboundParents.keys().next().value;
      if (oldest === undefined) break;
      reboundParents.delete(oldest);
    }
  };
  const resolveReboundParent = (
    from: string,
    childSessionId: string,
    isLocalTarget: boolean,
    since = 0,
  ): { to: string; toScope: ExternalChatScope | null } | null => {
    let current = from;
    let scope: ExternalChatScope | null = null;
    const visited = new Set<string>([from]);
    for (let hops = 0; hops < 8; hops += 1) {
      const mapped = reboundParents.get(current);
      if (!mapped || mapped.at < since) break;
      if (!isLocalTarget && !mapped.movedChildIds.has(childSessionId)) break;
      if (visited.has(mapped.to)) break;
      visited.add(mapped.to);
      current = mapped.to;
      scope = mapped.toScope;
    }
    return current === from ? null : { to: current, toScope: scope };
  };
  /** The chat that took `parentSessionId`'s place at or after `since` (a Lead made a scout), or null. */
  const parentReboundSince = (parentSessionId: string, since: number): { to: string; toScope: ExternalChatScope | null } | null =>
    resolveReboundParent(parentSessionId, "", true, since);
  /** Parents recently deleted WITH subagent cascade (`deleteSubagentsElsewhere`), distinct from keep-subagent / Scout deletes. */
  const CASCADE_DELETED_PARENTS_TTL_MS = 10 * 60_000;
  const MAX_CASCADE_DELETED_PARENTS = 256;
  const cascadeDeletedParents = new Map<string, number>();
  const recordCascadeDeletedParents = (parents: Iterable<string>): void => {
    const at = now();
    for (const [id, recordedAt] of cascadeDeletedParents) {
      if (at - recordedAt > CASCADE_DELETED_PARENTS_TTL_MS) cascadeDeletedParents.delete(id);
    }
    for (const id of parents) {
      const trimmed = id.trim();
      if (!trimmed) continue;
      cascadeDeletedParents.delete(trimmed);
      cascadeDeletedParents.set(trimmed, at);
    }
    while (cascadeDeletedParents.size > MAX_CASCADE_DELETED_PARENTS) {
      const oldest = cascadeDeletedParents.keys().next().value;
      if (oldest === undefined) break;
      cascadeDeletedParents.delete(oldest);
    }
  };
  /** Whether `parentSessionId` was deleted with a subagent cascade at or after `since`. */
  const parentCascadeDeletedSince = (parentSessionId: string, since: number): boolean => {
    const trimmed = parentSessionId.trim();
    if (!trimmed) return false;
    const at = cascadeDeletedParents.get(trimmed);
    if (at === undefined) return false;
    if (now() - at > CASCADE_DELETED_PARENTS_TTL_MS) {
      cascadeDeletedParents.delete(trimmed);
      return false;
    }
    return at >= since;
  };
  /**
   * Parents whose mirrored cards were pruned on delete; stops stale heartbeats/re-opens
   * from reviving `activeMirroredCards`, persisted across brain restarts for `REMOTE_CHILD_UNUSED_MS`.
   * Healed entries persist `clearedAt >= deletedAt` so sibling brains sharing `stateDir`
   * converge via last-writer-wins instead of resurrecting cleared tombstones.
   */
  const MAX_DELETED_PARENTS = 1024;
  type DeletedParentEntry = { gen: number; deletedAt: number; clearedAt?: number; firstSeenAt: number };
  const deletedParents = new Map<string, DeletedParentEntry>();
  let nextDeletedParentGen = 0;
  let deletedParentsLoaded = false;
  let deletedParentsDirty = false;
  let deletedParentsCorruptPending = false;
  let deletedParentsReadFailed = false;
  let deletedParentsTracker = createFileVersionTracker(deletedParentsPath);
  const pendingTombstonedOpens = new Map<string, symbol>();
  const readDeletedParentsArray = (): unknown[] | "unreadable" | "corrupt" => {
    let text: string;
    try {
      text = deletedParentsTracker.read();
    } catch (error) {
      return (error as NodeJS.ErrnoException | null)?.code === "ENOENT" ? [] : "unreadable";
    }
    try {
      const raw = JSON.parse(text) as unknown;
      return Array.isArray(raw) ? raw : "corrupt";
    } catch {
      return "corrupt";
    }
  };
  const mergeDeletedParentsFromDisk = (options?: { setAside?: boolean }): boolean => {
    const rawOnDisk = readDeletedParentsArray();
    let onDisk: unknown[] | null;
    if (rawOnDisk === "unreadable") {
      deletedParentsReadFailed = true;
      onDisk = null;
    } else if (rawOnDisk === "corrupt") {
      if (options?.setAside === true) {
        const aside = setAsideCorruptFile(deletedParentsPath, now());
        logger?.warn("cross_scope_chats.deleted_parents_file_corrupt", { setAside: aside !== null });
        deletedParentsReadFailed = aside === null;
        onDisk = aside ? [] : null;
      } else {
        // Schedule lock-guarded repair on the next pump/shutdown without re-parsing the same corrupt file on every check.
        deletedParentsDirty = true;
        deletedParentsCorruptPending = true;
        deletedParentsReadFailed = false;
        onDisk = null;
      }
    } else {
      onDisk = rawOnDisk;
    }
    if (!onDisk) return false;
    const at = now();
    type Candidate = { parentSessionId: string; deletedAt: number; clearedAt?: number; firstSeenAt: number; gen: number | null; order: number };
    const merged = new Map<string, Candidate>();
    for (const [parentSessionId, entry] of deletedParents) {
      if (at - deletedParentEffectiveAt(entry) < REMOTE_CHILD_UNUSED_MS) {
        merged.set(parentSessionId, {
          parentSessionId,
          deletedAt: entry.deletedAt,
          ...(entry.clearedAt !== undefined ? { clearedAt: entry.clearedAt } : {}),
          firstSeenAt: entry.firstSeenAt,
          gen: entry.gen,
          order: entry.gen,
        });
      }
    }
    for (const raw of onDisk) {
      const record = readDeletedParent(raw);
      if (!record) continue;
      const existing = merged.get(record.parentSessionId);
      if (!existing) {
        const candidate: Candidate = {
          parentSessionId: record.parentSessionId,
          deletedAt: record.deletedAt,
          ...(record.clearedAt !== undefined ? { clearedAt: record.clearedAt } : {}),
          firstSeenAt: at,
          gen: null,
          order: 0,
        };
        if (at - deletedParentEffectiveAt(candidate) < REMOTE_CHILD_UNUSED_MS) {
          merged.set(record.parentSessionId, candidate);
        }
        continue;
      }
      const nextDeletedAt = Math.max(existing.deletedAt, record.deletedAt);
      const bestClearedAt = existing.clearedAt === undefined
        ? record.clearedAt
        : record.clearedAt === undefined
          ? existing.clearedAt
          : Math.max(existing.clearedAt, record.clearedAt);
      const nextClearedAt = bestClearedAt !== undefined && bestClearedAt >= nextDeletedAt ? bestClearedAt : undefined;
      const diskAdvanced = record.deletedAt > existing.deletedAt
        || (record.clearedAt !== undefined && (existing.clearedAt === undefined || record.clearedAt > existing.clearedAt));
      // Bump `gen` only when the disk carries a strictly newer active delete so
      // in-flight heals for unchanged tombstones are never falsely superseded.
      const becameNewerActiveDelete = nextClearedAt === undefined && record.deletedAt > existing.deletedAt;
      const nextCandidate: Candidate = {
        parentSessionId: record.parentSessionId,
        deletedAt: nextDeletedAt,
        ...(nextClearedAt !== undefined ? { clearedAt: nextClearedAt } : {}),
        firstSeenAt: diskAdvanced ? at : existing.firstSeenAt,
        gen: becameNewerActiveDelete ? null : existing.gen,
        order: existing.order,
      };
      if (at - deletedParentEffectiveAt(nextCandidate) < REMOTE_CHILD_UNUSED_MS) {
        merged.set(record.parentSessionId, nextCandidate);
      } else {
        merged.delete(record.parentSessionId);
      }
    }
    const kept = [...merged.values()]
      .sort((a, b) => (deletedParentEffectiveAt(a) - deletedParentEffectiveAt(b)) || (a.order - b.order))
      .slice(-MAX_DELETED_PARENTS);
    deletedParents.clear();
    for (const entry of kept) {
      deletedParents.set(entry.parentSessionId, {
        gen: entry.gen ?? ++nextDeletedParentGen,
        deletedAt: entry.deletedAt,
        ...(entry.clearedAt !== undefined ? { clearedAt: entry.clearedAt } : {}),
        firstSeenAt: entry.firstSeenAt,
      });
    }
    deletedParentsLoaded = true;
    deletedParentsCorruptPending = false;
    deletedParentsReadFailed = false;
    return true;
  };
  if (!mergeDeletedParentsFromDisk()) {
    logger?.warn("cross_scope_chats.deleted_parents_load_failed", { error: "the file could not be read at startup; will retry" });
  }
  const syncDeletedParentsFromDiskIfChanged = (): void => {
    if (!deletedParentsReadFailed) {
      if (deletedParentsCorruptPending && !deletedParentsTracker.changed()) return;
      if (deletedParentsLoaded && !deletedParentsTracker.changed()) return;
    }
    mergeDeletedParentsFromDisk({ setAside: false });
  };
  const saveDeletedParents = (): boolean =>
    lockedSave(
      deletedParentsPath,
      () => mergeDeletedParentsFromDisk({ setAside: true }),
      () => [...deletedParents.entries()].map(([parentSessionId, entry]): DeletedParentRecord => ({
        parentSessionId,
        deletedAt: entry.deletedAt,
        ...(entry.clearedAt !== undefined ? { clearedAt: entry.clearedAt } : {}),
      })),
      "deleted_parents",
      (writtenText) => {
        // Capture the version while still holding the file lock so a sibling write
        // right after release can never be mistaken for our own save.
        deletedParentsDirty = false;
        deletedParentsLoaded = true;
        deletedParentsCorruptPending = false;
        deletedParentsReadFailed = false;
        deletedParentsTracker.wrote(writtenText);
      },
    );
  const deletedParentGen = (trimmedParentId: string): number | undefined => {
    if (!trimmedParentId) return undefined;
    syncDeletedParentsFromDiskIfChanged();
    const entry = deletedParents.get(trimmedParentId);
    if (!entry) return undefined;
    if (now() - deletedParentEffectiveAt(entry) >= REMOTE_CHILD_UNUSED_MS) {
      deletedParents.delete(trimmedParentId);
      return undefined;
    }
    return entry.clearedAt === undefined ? entry.gen : undefined;
  };
  const recordDeletedParents = (parents: Iterable<string>): void => {
    syncDeletedParentsFromDiskIfChanged();
    const at = now();
    let changed = false;
    for (const id of parents) {
      const trimmed = id.trim();
      if (!trimmed) continue;
      const existing = deletedParents.get(trimmed);
      // Beat any prior `deletedAt` or `clearedAt` by at least 1 ms so a same-ms
      // re-delete or delete->heal->delete under a frozen/stepped-back clock
      // stays strictly newer than sibling heals on merge.
      const nextDeletedAt = Math.max(
        at,
        existing ? existing.deletedAt + 1 : -Infinity,
        existing?.clearedAt !== undefined ? existing.clearedAt + 1 : -Infinity,
      );
      deletedParents.delete(trimmed);
      deletedParents.set(trimmed, { gen: ++nextDeletedParentGen, deletedAt: nextDeletedAt, firstSeenAt: at });
      changed = true;
    }
    if (!changed) return;
    for (const [id, entry] of deletedParents) {
      if (at - deletedParentEffectiveAt(entry) >= REMOTE_CHILD_UNUSED_MS) deletedParents.delete(id);
    }
    while (deletedParents.size > MAX_DELETED_PARENTS) {
      const oldest = deletedParents.keys().next().value;
      if (oldest === undefined) break;
      deletedParents.delete(oldest);
    }
    deletedParentsDirty = true;
    saveDeletedParents();
  };
  const clearDeletedParent = (parentSessionId: string, expectedGen?: number): void => {
    const trimmed = parentSessionId.trim();
    if (!trimmed) return;
    syncDeletedParentsFromDiskIfChanged();
    const existing = deletedParents.get(trimmed);
    if (!existing || existing.clearedAt !== undefined) return;
    if (expectedGen !== undefined && existing.gen !== expectedGen) return;
    // Stamp `clearedAt` with the observed `deletedAt` (not `now()`) so a heal
    // never erases a sibling brain's newer delete and still wins under clock step-back.
    deletedParents.delete(trimmed);
    deletedParents.set(trimmed, {
      gen: existing.gen,
      deletedAt: existing.deletedAt,
      clearedAt: existing.deletedAt,
      firstSeenAt: now(),
    });
    deletedParentsDirty = true;
    saveDeletedParents();
  };
  const isTombstoneSuperseded = (trimmedParentId: string, tombGen: number): boolean => {
    const currentGen = deletedParentGen(trimmedParentId);
    return currentGen !== undefined && currentGen !== tombGen;
  };
  const cardSender = deps.deliverRemoteCard
    ? createRemoteCardSender({
        send: deps.deliverRemoteCard,
        tokenOf: childWakeToken,
        thisMachineKey: () => deps.thisMachineKey?.() ?? null,
        now,
        logger,
      })
    : null;

  const hasChat = (runtime: AdeRuntime, sessionId: string): boolean =>
    runtime.agentChatService?.permissionLevelOf(sessionId) != null
    || runtime.sessionService?.get(sessionId) != null;

  /** The runtime of a scope that is open now. Never boots it. */
  const openRuntimeOf = async (scope: ExternalChatScope): Promise<AdeRuntime | null> =>
    scope.kind === "project"
      ? (await deps.scopeRegistry.getIfBooted(scope.projectId)?.catch(() => null))?.runtime ?? null
      : await (scope.kind === "bots" ? deps.botsScope : deps.personalChatScope)?.peekRuntime()?.catch(() => null) ?? null;

  /** Every runtime open on this machine: projects, personal chats, scouts. Never boots one. */
  const openRuntimes = async (): Promise<AdeRuntime[]> => {
    const projects = deps.projectRegistry.list().map(async (record) =>
      (await deps.scopeRegistry.getIfBooted(record.projectId)?.catch(() => null))?.runtime ?? null);
    const others = [deps.personalChatScope, deps.botsScope].map(async (scope) =>
      await scope?.peekRuntime()?.catch(() => null) ?? null);
    return (await Promise.all([...projects, ...others])).filter((runtime): runtime is AdeRuntime => runtime != null);
  };

  /**
   * Local runtimes that may hold children of `parentSessionId`: every open
   * runtime plus any non-blocked project or personal scope named by queued local
   * outbox wakes or live local mirrored cards for that parent.
   */
  const runtimesForParentChildren = async (parentSessionId: string): Promise<AdeRuntime[]> => {
    const from = parentSessionId.trim();
    const runtimes = new Set<AdeRuntime>(await openRuntimes());
    if (!from) return [...runtimes];
    const projectIdsToBoot = new Set<string>();
    let bootPersonal = false;
    const noteChildProjectRoot = (root: string | undefined): void => {
      const trimmed = root?.trim();
      if (!trimmed) return;
      const scope = scopeOfProjectRoot(trimmed);
      if (scope.kind === "project") {
        if (!deps.scopeRegistry.isOpenBlocked(scope.projectId)) projectIdsToBoot.add(scope.projectId);
      } else if (scope.kind === "personal") {
        bootPersonal = true;
      }
    };
    for (const entry of outbox) {
      if (entry.target.kind === "local" && entry.wake.parentSessionId === from) {
        noteChildProjectRoot(entry.wake.childProjectRoot);
      }
    }
    for (const card of activeMirroredCards.values()) {
      if (!card.childMachineKey && card.parentSessionId === from) {
        noteChildProjectRoot(card.childProjectRoot);
      }
    }
    const extra: Array<Promise<AdeRuntime | null>> = [...projectIdsToBoot].map(async (projectId) =>
      (await deps.scopeRegistry.get(projectId).catch((error: unknown) => {
        logger?.warn("cross_scope_chats.parent_children_scope_boot_failed", {
          parentSessionId: from,
          projectId,
          error: errorMessage(error),
        });
        return null;
      }))?.runtime ?? null);
    if (bootPersonal && deps.personalChatScope) {
      extra.push(deps.personalChatScope.runtimeForDelivery().catch((error: unknown) => {
        logger?.warn("cross_scope_chats.parent_children_scope_boot_failed", {
          parentSessionId: from,
          projectId: null,
          scope: "personal",
          error: errorMessage(error),
        });
        return null;
      }));
    }
    for (const runtime of await Promise.all(extra)) {
      if (runtime) runtimes.add(runtime);
    }
    return [...runtimes];
  };

  type LocateOptions = { boot: boolean; hint?: ExternalChatScope | null };

  /**
   * The runtime holding `sessionId` on this machine. Booted scopes are always
   * searched; with `boot`, the hinted scope may be started to look. Nothing
   * else is ever booted: a full project boot opens its database and builds
   * every service.
   */
  const lookupChat = async (
    sessionId: string,
    options: LocateOptions,
    retainRuntime: boolean,
  ): Promise<{ scope: ExternalChatScope; runtime: AdeRuntime } | null> => {
    const tryPersonal = async (boot: boolean) => {
      const pending = boot
        ? deps.personalChatScope?.runtimeForDelivery() ?? null
        : deps.personalChatScope?.peekRuntime() ?? null;
      const runtime = pending ? await pending.catch(() => null) : null;
      return runtime && hasChat(runtime, sessionId)
        ? { scope: { kind: "personal" } as const, runtime }
        : null;
    };
    const tryBots = async (boot: boolean) => {
      const bots = deps.botsScope;
      if (!bots) return null;
      const pending = boot ? bots.runtimeForDelivery() : bots.peekRuntime();
      const runtime = pending ? await pending.catch(() => null) : null;
      return runtime && hasChat(runtime, sessionId)
        ? { scope: { kind: "bots" } as const, runtime }
        : null;
    };
    const tryProject = (projectId: string, boot: boolean) => withScopeSnapshot(async (until) => {
      const pending = boot ? deps.scopeRegistry.get(projectId) : deps.scopeRegistry.getIfBooted(projectId, until);
      const scope = pending ? await pending.catch(() => null) : null;
      if (!scope || !hasChat(scope.runtime, sessionId)) return null;
      // Only a caller taking the runtime needs it beyond this lookup. An
      // explicit get already joined it, including through a moved project ID.
      if (!boot && retainRuntime && deps.scopeRegistry.retainIfCurrent?.(projectId, scope) === false) return null;
      return { scope: { kind: "project", projectId } as const, runtime: scope.runtime };
    });
    const hint = options.hint ?? null;
    if (hint?.kind === "personal") {
      const found = await tryPersonal(options.boot);
      if (found) return found;
    } else if (hint?.kind === "bots") {
      const found = await tryBots(options.boot);
      if (found) return found;
    } else if (hint?.kind === "project") {
      const found = await tryProject(hint.projectId, options.boot);
      if (found) return found;
    }
    const personal = await tryPersonal(false);
    if (personal) return personal;
    const bots = await tryBots(false);
    if (bots) return bots;
    for (const record of deps.projectRegistry.list()) {
      const found = await tryProject(record.projectId, false);
      if (found) return found;
    }
    return null;
  };

  const locateChat = (sessionId: string, options: LocateOptions) => lookupChat(sessionId, options, true);

  /** Non-blocked scopes that have a readable transcript file for `sessionId` on disk. Never boots. */
  const findChatsOnDisk = (sessionId: string): ExternalChatScope[] => {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return [];
    const matches: ExternalChatScope[] = [];
    const hasTranscript = (root: string) => {
      const layout = resolveAdeLayout(root);
      return resolveReadableHistoryPath(path.join(layout.chatTranscriptsDir, `${sessionId}.jsonl`))
        ?? resolveReadableHistoryPath(path.join(layout.transcriptsDir, `${sessionId}.chat.jsonl`))
        ?? resolveReadableHistoryPath(path.join(layout.transcriptsDir, `${sessionId}.log`));
    };
    if (deps.personalChatScope?.stateRoot && hasTranscript(deps.personalChatScope.stateRoot)) matches.push({ kind: "personal" });
    if (deps.botsScope && hasTranscript(deps.botsScope.stateRoot)) matches.push({ kind: "bots" });
    for (const record of deps.projectRegistry.list()) {
      // A refused project's transcripts are not stat'd here, on the brain's thread.
      if (deps.scopeRegistry.isOpenBlocked(record.projectId)) continue;
      if (hasTranscript(record.rootPath)) matches.push({ kind: "project", projectId: record.projectId });
    }
    return matches;
  };

  /**
   * Where a chat id lives on this machine, for another machine (or this CLI)
   * asking "do you have it?". Booted scopes first, then each project's
   * transcripts on disk, so an unopened project still answers. Never boots.
   */
  const findChat = async (
    sessionId: string,
    options?: { skipBootedLookup?: true },
  ): Promise<ExternalChatScope | null> => {
    if (!options?.skipBootedLookup) {
      const located = await lookupChat(sessionId, { boot: false }, false);
      if (located) return located.scope;
    }
    return findChatsOnDisk(sessionId)[0] ?? null;
  };

  /**
   * Finds `sessionId` in booted scopes first; when missed (e.g. after a
   * machine restart/sleep or unloaded project scope), boots each matching
   * non-blocked on-disk scope first and then falls back to `hint`.
   *
   * Returns `null` only when absence is confirmed (no matching scope had the
   * row and no unchecked scope is open-blocked). Returns `undefined` when
   * reachability is indeterminate (open-blocked project or transient boot
   * error) so callers (`resolveParentAfterCall` failing open, `deliverLocally`
   * and `acceptRemoteCardAnswer` returning `"failed"`, `cloudLaunchParents`
   * rejecting without marking orphaned, and `respondToExternalChildPendingInput`
   * throwing a retryable error) never mistake an unbootable scope for a deleted
   * chat.
   */
  const locateChatBootingIfFound = async (
    sessionId: string,
    hint?: ExternalChatScope | null,
  ): Promise<{ scope: ExternalChatScope; runtime: AdeRuntime } | null | undefined> => {
    const booted = await locateChat(sessionId, { boot: false, hint });
    if (booted) return booted;
    const bootScope = async (
      scope: ExternalChatScope,
    ): Promise<{ scope: ExternalChatScope; runtime: AdeRuntime } | null | undefined> => {
      if (scope.kind === "project") {
        if (deps.scopeRegistry.isOpenBlocked(scope.projectId)) return undefined;
        try {
          const opened = await deps.scopeRegistry.get(scope.projectId);
          return hasChat(opened.runtime, sessionId) ? { scope, runtime: opened.runtime } : null;
        } catch (error: unknown) {
          logger?.warn("cross_scope_chats.locate_boot_failed", {
            sessionId,
            projectId: scope.projectId,
            error: errorMessage(error),
          });
          return undefined;
        }
      }
      if (scope.kind === "bots") {
        if (!deps.botsScope) return null;
        try {
          const runtime = await deps.botsScope.runtimeForDelivery();
          return hasChat(runtime, sessionId) ? { scope, runtime } : null;
        } catch (error: unknown) {
          logger?.warn("cross_scope_chats.locate_boot_failed", {
            sessionId,
            scope: "bots",
            error: errorMessage(error),
          });
          return undefined;
        }
      }
      if (!deps.personalChatScope) return null;
      try {
        const runtime = await deps.personalChatScope.runtimeForDelivery();
        return hasChat(runtime, sessionId) ? { scope, runtime } : null;
      } catch (error: unknown) {
        logger?.warn("cross_scope_chats.locate_boot_failed", {
          sessionId,
          scope: "personal",
          error: errorMessage(error),
        });
        return undefined;
      }
    };
    const candidates = findChatsOnDisk(sessionId);
    if (hint && !candidates.some((candidate) => sameExternalChatScope(candidate, hint))) {
      candidates.push(hint);
    }
    let indeterminate = false;
    for (const candidate of candidates) {
      const result = await bootScope(candidate);
      if (result) return result;
      if (result === undefined) indeterminate = true;
    }
    if (indeterminate) return undefined;
    const rechecked = await locateChat(sessionId, { boot: false });
    if (rechecked) return rechecked;
    const hintUnconfigured = !hint
      || (hint.kind === "bots" && !deps.botsScope)
      || (hint.kind === "personal" && !deps.personalChatScope);
    if (hintUnconfigured) {
      if (deps.projectRegistry.list().some((record) => deps.scopeRegistry.isOpenBlocked(record.projectId))) {
        return undefined;
      }
    }
    return null;
  };

  /** The registered bots or project scope matching `rootPath`, or null when unregistered. */
  const registeredScopeOfProjectRoot = (rootPath: string): ExternalChatScope | null => {
    if (deps.botsScope && samePathOnPlatform(deps.botsScope.stateRoot, rootPath)) return { kind: "bots" };
    const record = deps.projectRegistry.list().find((candidate) => samePathOnPlatform(candidate.rootPath, rootPath));
    return record ? { kind: "project", projectId: record.projectId } : null;
  };

  /** The scope a child's own project root names, for its failure notice. */
  const scopeOfProjectRoot = (rootPath: string): ExternalChatScope =>
    registeredScopeOfProjectRoot(rootPath) ?? { kind: "personal" };

  /**
   * Before a chat on this machine starts a child in a scope that is not its
   * own, record where it lives and how much it may do, so the child is clamped
   * to the right level and can find it again when it finishes.
   */
  const rememberLocalCaller = async (
    callerChatSessionId: string,
    target: ExternalChatScope,
  ): Promise<{ scope: ExternalChatScope; permissionLevel: PermissionLevel | null } | null> => {
    const located = await locateChat(callerChatSessionId, { boot: false });
    if (!located) return null;
    const permissionLevel = located.runtime.agentChatService?.permissionLevelOf(callerChatSessionId) ?? null;
    if (!sameExternalChatScope(located.scope, target)) {
      rememberExternalChat(callerChatSessionId, {
        scope: located.scope,
        machineKey: null,
        machineName: null,
        permissionLevel,
        ...(located.runtime.agentChatService?.isUnattendedCaller?.(callerChatSessionId) ? { inheritedUnattended: true } : {}),
        childReportMode: leadReportModeOf(located.runtime.sessionService.get(callerChatSessionId)),
      });
    }
    return { scope: located.scope, permissionLevel };
  };

  /**
   * `requestedAt`: when the child was asked for. A parent that became another
   * chat since then (`rebindRemoteChildrenParent` could not move a child not
   * recorded yet) gives it to that chat, as the ones it moved.
   */
  const recordRemoteChild = ({ requestedAt, ...asked }: Omit<RemoteChildRecord, "recordedAt" | "usedAt" | "working" | "formerParents"> & { requestedAt?: number }): void => {
    const at = now();
    const rebound = requestedAt === undefined ? null : parentReboundSince(asked.parentChatSessionId, requestedAt);
    const record = rebound
      ? { ...asked, parentChatSessionId: rebound.to, parentScope: rebound.toScope, formerParents: [asked.parentChatSessionId] }
      : asked;
    remoteChildren = remoteChildren.filter((entry) =>
      entry.childSessionId !== record.childSessionId && at - entry.usedAt < REMOTE_CHILD_UNUSED_MS);
    remoteChildren.push({
      ...record,
      ...(record.cloud && !record.machineKey ? { provisioning: true as const } : {}),
      working: true,
      recordedAt: at,
      usedAt: at,
    });
    saveChildren();
  };

  /** What a report or a card says about its child: at work, or done with its turn. */
  const noteRemoteChildWorking = (childSessionId: string, working: boolean): void => {
    // Found by id each time: a save merges the file in and may replace the record.
    const child = remoteChildren.find((entry) => entry.childSessionId === childSessionId);
    if (!child) return;
    const stale = now() - child.usedAt > REMOTE_CHILD_TOUCH_MS;
    if ((child.working === true) === working && !stale) return;
    if (working) child.working = true;
    else delete child.working;
    child.usedAt = now();
    saveChildren();
  };

  /**
   * How many subagents of `parentSessionId` on other machines are still at
   * work, a DAEX Cloud one whose computer is still starting included. Peers and
   * questions to a scout are not its crew.
   */
  const countActiveRemoteChildren = (parentSessionId: string, exceptChildSessionId?: string): number => {
    const parent = parentSessionId.trim();
    const excluded = exceptChildSessionId?.trim() || null;
    const at = now();
    return remoteChildren.filter((child) => child.parentChatSessionId === parent
      && (!excluded || child.childSessionId !== excluded)
      && child.working === true
      && !child.peer
      && !isBotAskChildSessionId(child.childSessionId)
      && at - child.usedAt < REMOTE_CHILD_WORKING_MS).length;
  };

  /**
   * A chat's children on other machines (plus queued local outbox wakes and
   * live local/remote mirrored cards), given to the chat that takes its place
   * here (a Lead saved as a scout). Their machines keep naming the old chat,
   * so remote child records keep that name and their reports go on to the new
   * one, as do local and remote reports and cards already here. `toScope`:
   * where the new chat lives, so a report can open it. Returns how many remote
   * children moved.
   */
  const rebindRemoteChildrenParent = (
    fromParentSessionId: string,
    toParentSessionId: string,
    toScope: ExternalChatScope | null = null,
  ): number => {
    const from = fromParentSessionId.trim();
    const to = toParentSessionId.trim();
    if (!from || !to || from === to) return 0;
    // Another brain on this home may have recorded a child since this one read the file.
    mergeChildrenFromDisk();
    const moved = remoteChildren.filter((child) => child.parentChatSessionId === from);
    if (moved.length) {
      const at = now();
      for (const child of moved) {
        child.parentChatSessionId = to;
        child.parentScope = toScope;
        child.formerParents = [...new Set([...(child.formerParents ?? []), from])];
        // Recorded anew, so no brain's older copy undoes it. `usedAt` stays: a new parent is no sign of life.
        child.recordedAt = at;
      }
      saveChildren();
    }
    const movedIds = new Set(moved.map((child) => child.childSessionId));
    recordReboundParent(from, to, toScope, movedIds);
    let requeued = false;
    const seenKeys = new Set(outbox.map((entry) => entry.key));
    const droppedKeys = new Set<string>();
    for (const entry of outbox) {
      if (entry.wake.parentSessionId !== from || inFlight.has(entry.key)) continue;
      const isLocalTarget = entry.target.kind === "local";
      if (!isLocalTarget && !movedIds.has(entry.wake.childSessionId)) continue;
      const nextKey = spawnDeliveryKey(to, entry.wake.childSessionId, entry.wake.spawnCompletion.childTurnId);
      seenKeys.delete(entry.key);
      if (seenKeys.has(nextKey)) {
        droppedKeys.add(entry.key);
        requeued = true;
        continue;
      }
      seenKeys.add(nextKey);
      entry.wake = { ...entry.wake, parentSessionId: to };
      entry.key = nextKey;
      if (entry.target.kind === "local") {
        entry.target = toScope ? { kind: "local", scope: toScope } : { kind: "local" };
      }
      entry.nextAttemptAt = Math.min(entry.nextAttemptAt, now());
      requeued = true;
    }
    if (droppedKeys.size) {
      outbox = outbox.filter((entry) => !droppedKeys.has(entry.key));
    }
    if (requeued) {
      saveOutbox();
      void pump();
    }
    let movedCards = 0;
    clearDeletedParent(to);
    const oldParentScope = externalChatContext(from)?.scope ?? null;
    for (const [key, card] of [...activeMirroredCards]) {
      if (card.parentSessionId !== from) continue;
      if (card.childMachineKey && !movedIds.has(card.childSessionId)) continue;
      const wasPendingAnswer = pendingAnsweredMirroredCards.has(key);
      deleteMirroredCard(key);
      const { shownRuntime: _shown, ...cardData } = card;
      const movedCard: ActiveMirroredCard = { ...cardData, parentSessionId: to };
      const nextKey = mirroredCardKey(to, card.childSessionId, card.childItemId);
      activeMirroredCards.set(nextKey, movedCard);
      if (wasPendingAnswer) pendingAnsweredMirroredCards.add(nextKey);
      void showMirroredCard({
        kind: "resolved",
        parentSessionId: from,
        childSessionId: card.childSessionId,
        childItemId: card.childItemId,
        resolution: "cancelled",
      }, oldParentScope);
      void showMirroredCard(toMirrorOpenEvent(movedCard), toScope);
      movedCards += 1;
    }
    const atRebind = now();
    const applyRebind = (): number => {
      const movedLocal = remoteTerminalWatchGrants.filter(
        (grant) => grant.retiredAtMs == null && grant.callerChatSessionId === from,
      );
      for (const grant of movedLocal) {
        grant.callerChatSessionId = to;
        grant.callerScope = toScope;
        grant.formerCallers = [...new Set([...(grant.formerCallers ?? []), from])];
        grant.updatedAtMs = Math.max(atRebind, grant.updatedAtMs + 1);
      }
      return movedLocal.length;
    };
    const rebindLock = withRemoteWatchGrantsLock(() => {
      const count = applyRebind();
      return { save: count > 0, result: count };
    });
    let movedWatchesCount = 0;
    if (rebindLock.ok) {
      movedWatchesCount = rebindLock.result;
    } else {
      movedWatchesCount = applyRebind();
      if (movedWatchesCount > 0) remoteTerminalWatchesDirty = true;
    }
    if (movedWatchesCount > 0) {
      notifyRemoteWatchChatChanged(from, oldParentScope);
      notifyRemoteWatchChatChanged(to, toScope);
    }
    if (moved.length || requeued || movedCards || movedWatchesCount) {
      logger?.info("cross_scope_chats.remote_children_rebound", {
        from,
        to,
        children: moved.length,
        outboxRequeued: requeued,
        mirroredCards: movedCards,
        remoteTerminalWatches: movedWatchesCount,
      });
    }
    return moved.length;
  };

  const remoteChild = (childSessionId: string): Readonly<RemoteChildRecord> | null =>
    remoteChildren.find((entry) => entry.childSessionId === childSessionId) ?? null;

  /**
   * The DAEX Cloud children of chats here that still owe a report, and whose agent runs (or ran). Also a day and more
   * after their last report, when a parent no longer counts them as active: their computer can go at any time, and the
   * parent still waits. A record stays longer (`REMOTE_CHILD_UNUSED_MS`) than the server keeps the launch.
   * One with a card open here counts too: the person must not be asked for a computer that is gone.
   */
  const workingCloudChildren = (): Array<Readonly<RemoteChildRecord>> => {
    const withCards = new Set([...activeMirroredCards.values()].filter((card) => card.childMachineKey).map((card) => card.childSessionId));
    return remoteChildren.filter((child) => child.cloud && !child.provisioning && (child.working || withCards.has(child.childSessionId)));
  };

  /** Marks a DAEX Cloud child as no longer provisioning (started or cancelled). */
  const markRemoteChildStarted = (childSessionId: string): void => {
    const child = remoteChildren.find((entry) => entry.childSessionId === childSessionId);
    if (!child?.provisioning) return;
    delete child.provisioning;
    child.usedAt = now();
    saveChildren();
  };

  /**
   * The computer a DAEX Cloud launch ended up on: unknown when its child was
   * recorded, and another one after a retry. Pass `started: false` when binding
   * the machineKey while the launch is still provisioning (clone/setup).
   */
  const bindRemoteChild = (
    childSessionId: string,
    machine: { machineKey: string; machineName?: string | null; started?: boolean },
  ): void => {
    const child = remoteChildren.find((entry) => entry.childSessionId === childSessionId);
    const machineName = machine.machineName?.trim() || child?.machineName;
    if (!child || !machineName) return;
    const nextProvisioning = machine.started === false ? child.provisioning : undefined;
    if (
      child.machineKey === machine.machineKey
      && child.machineName === machineName
      && child.provisioning === nextProvisioning
    ) return;
    child.machineKey = machine.machineKey;
    child.machineName = machineName;
    if (nextProvisioning) child.provisioning = true;
    else delete child.provisioning;
    // The newest use wins a merge, so another brain's unbound copy never does.
    child.usedAt = now();
    saveChildren();
  };

  const recordMovedParentGrant = (grant: MovedParentGrant): boolean => {
    const parentChatSessionId = grant.parentChatSessionId.trim();
    const sourceMachineKey = grant.sourceMachineKey.trim();
    const wakeToken = grant.wakeToken.trim();
    if (!parentChatSessionId || !sourceMachineKey || !wakeToken) return false;
    const at = now();
    const parentScope = grant.parentProjectRoot.trim()
      ? scopeOfProjectRoot(grant.parentProjectRoot)
      : null;
    movedParentGrants = movedParentGrants.filter((entry) =>
      !(entry.parentChatSessionId === parentChatSessionId && entry.sourceMachineKey === sourceMachineKey)
      && at - entry.usedAt < REMOTE_CHILD_UNUSED_MS);
    movedParentGrants.push({
      parentChatSessionId,
      parentScope,
      sourceMachineKey,
      sourceMachineName: grant.sourceMachineName.trim() || sourceMachineKey,
      wakeToken,
      recordedAt: at,
      usedAt: at,
    });
    // Forwarding is confirmed only once the grant is on disk: a destination that
    // restarts without it would hold every forwarded report as pending.
    return saveMovedParentGrants();
  };

  /**
   * The parent is the old copy of a chat that moved to another machine, and
   * that copy was deleted here: the report goes on to the moved chat
   * (`routePastDeletedCopy`). Null when the parent is no such copy, and the
   * caller calls it gone.
   */
  const forwardPastDeletedCopy = (
    parentSessionId: string,
    wake: ExternalParentWakePayload,
    childProjectRoot: string | undefined,
  ): ExternalWakeDeliveryResult | null => {
    const forwarded = routePastDeletedCopy(router, parentSessionId, wake, childProjectRoot);
    if (!forwarded) return null;
    logger?.info("cross_scope_chats.forwarded_past_deleted_copy", {
      parentSessionId,
      movedChatId: forwarded.movedChatId,
      childSessionId: wake.childSessionId,
      routed: forwarded.result === "delivered",
    });
    return forwarded.result;
  };

  const hasUnbootedScopeOnDisk = async (
    sessionId: string,
    hint: ExternalChatScope | null,
  ): Promise<boolean> => {
    if (hint?.kind === "project" && deps.scopeRegistry.isOpenBlocked(hint.projectId)) return true;
    const hintUnconfigured = !hint
      || (hint.kind === "bots" && !deps.botsScope)
      || (hint.kind === "personal" && !deps.personalChatScope);
    if (hintUnconfigured && deps.projectRegistry.list().some((record) => deps.scopeRegistry.isOpenBlocked(record.projectId))) {
      return true;
    }
    for (const scope of findChatsOnDisk(sessionId)) {
      const runtime = await openRuntimeOf(scope);
      // If the scope finished booting concurrently after `locateChat` missed it
      // and actually holds `sessionId`, treat as pending so retry heals instead
      // of permanently deleting the card.
      if (!runtime || hasChat(runtime, sessionId)) return true;
    }
    return false;
  };

  const deliverToRuntimeAndHeal = async (
    runtime: AdeRuntime,
    parentSessionId: string,
    wake: ExternalParentWakePayload,
    tombGenBefore: number | undefined,
  ): Promise<ExternalWakeDeliveryResult> => {
    const result = await runtime.agentChatService!.deliverExternalChildCompletion({ ...wake, parentSessionId });
    const trimmedParentId = parentSessionId.trim();
    if (
      (result === "delivered" || result === "pending")
      && tombGenBefore !== undefined
      && deletedParentGen(trimmedParentId) === tombGenBefore
    ) {
      clearDeletedParent(trimmedParentId, tombGenBefore);
    }
    return result;
  };

  const deliverLocally = async (
    parentSessionId: string,
    wake: ExternalParentWakePayload,
    hint: ExternalChatScope | null,
    childProjectRoot?: string,
  ): Promise<ExternalWakeDeliveryResult> => {
    const tombGenBefore = deletedParentGen(parentSessionId.trim());
    const located = await locateChatBootingIfFound(parentSessionId, hint);
    if (!located?.runtime.agentChatService) {
      return forwardPastDeletedCopy(parentSessionId, wake, childProjectRoot)
        ?? (located === undefined ? "failed" : "parent_gone");
    }
    return await deliverToRuntimeAndHeal(located.runtime, parentSessionId, wake, tombGenBefore);
  };

  /**
   * The wake text with a `daex chat read` hint for the child that ran on
   * another machine. None for a scout's answer (no chat to read) or a message
   * passed on to a moved chat (no child at all). Added once: a report passed
   * along a chain of moves already carries it from the first hop.
   */
  const withReadHint = (wakeText: string, childSessionId: string, machineName: string): string => {
    if (isBotAskChildSessionId(childSessionId) || isHostForwardChildSessionId(childSessionId)) return wakeText;
    if (wakeText.includes(`Read it with: daex chat read ${childSessionId}`)) return wakeText;
    // A DAEX Cloud chat is found by its id; its computer's name changes with its lane.
    const where = remoteChild(childSessionId)?.cloud ? "" : ` --machine ${JSON.stringify(machineName)}`;
    return `${wakeText}\n(It ran on ${machineName}. Read it with: daex chat read ${childSessionId}${where})`;
  };

  const summarizeRemoteTerminalWatch = (grant: RemoteTerminalWatchGrantRecord): TerminalWatchSummary => ({
    watchId: grant.watchId ?? grant.grantId,
    chatSessionId: grant.callerChatSessionId,
    terminalId: grant.terminalId,
    terminalTitle: grant.terminalTitle,
    match: grant.match,
    armedBy: grant.armedBy,
    status: grant.retiredAtMs == null ? "active" : "stopped",
    startedAt: new Date(grant.startedAtMs).toISOString(),
    expiresAt: new Date(grant.expiresAtMs).toISOString(),
    stoppedAt: grant.retiredAtMs == null ? null : new Date(grant.retiredAtMs).toISOString(),
    stopReason: grant.stopReason,
    wakeCount: grant.wakeCount,
    lastWokeAt: grant.lastWokeAtMs == null ? null : new Date(grant.lastWokeAtMs).toISOString(),
    bytesSeen: grant.bytesSeen,
    holding: false,
    machine: grant.machineName,
    machineKey: grant.machineKey,
  });

  const notifyRemoteWatchChatChanged = (chatSessionId: string, scopeHint: ExternalChatScope | null): void => {
    void locateChat(chatSessionId, { boot: false, hint: scopeHint })
      .then((found) => {
        try {
          found?.runtime.sessionService.notifyChanged?.(chatSessionId);
        } catch {
          // Best-effort UI refresh hint.
        }
      })
      .catch(() => undefined);
  };

  const sendBestEffortRemoteUnwatch = (
    grant: Pick<RemoteTerminalWatchGrantRecord, "grantId" | "watchId" | "machineKey" | "projectId" | "callerChatSessionId" | "armedCallerChatSessionId" | "formerCallers">,
  ): void => {
    const callRemote = deps.callRemote;
    if (!callRemote || grant.machineKey.startsWith("pending:")) return;
    const args: Record<string, unknown> = { grantId: grant.grantId };
    if (grant.watchId) args.watchId = grant.watchId;
    // Always unwatch under the chat id that originally armed the watch on the target
    // (after Lead->Scout rebind, the target still indexes the watch by the old foreign id).
    const targetCallerId = grant.armedCallerChatSessionId || grant.formerCallers?.[0] || grant.callerChatSessionId;
    void callRemote({
      machineKey: grant.machineKey,
      scope: grant.projectId ? { kind: "project", selector: grant.projectId } : { kind: "anyProject", originUrl: null },
      method: "ade/actions/call",
      params: {
        name: "run_ade_action",
        arguments: { domain: "terminal", action: "unwatch", args },
      },
      callerChatSessionId: targetCallerId,
      ownerChatSessionId: grant.callerChatSessionId,
    }).catch((error: unknown) => {
      logger?.info("cross_scope_chats.remote_terminal_unwatch_skipped", {
        grantId: grant.grantId,
        machineKey: grant.machineKey,
        error: errorMessage(error),
      });
    });
  };

  const deliverRemoteTerminalWatchWake = async (target: {
    machineKey: string;
    wakeToken: string;
    payload: RemoteTerminalWatchWakePayload;
  }): Promise<ExternalWakeDeliveryResult> => {
    const sender = deps.deliverRemoteTerminalWatch;
    if (!sender) return "failed";
    try {
      return await sender(target.machineKey, {
        wakeToken: target.wakeToken,
        terminalWatch: target.payload,
      });
    } catch (error) {
      if (error instanceof MachineNotFoundError) return "parent_gone";
      logger?.warn("cross_scope_chats.remote_terminal_watch_delivery_failed", {
        machineKey: target.machineKey,
        grantId: target.payload.grantId,
        seq: target.payload.seq,
        error: errorMessage(error),
      });
      return "failed";
    }
  };

  let remoteTerminalWatchFinalPump: Promise<void> | null = null;

  const pumpRemoteTerminalWatchFinalOutbox = (): Promise<void> => {
    if (remoteTerminalWatchFinalPump) return remoteTerminalWatchFinalPump;
    const run = async (): Promise<void> => {
      const tried = new Set<string>();
      for (;;) {
        const at = now();
        const entry = remoteTerminalWatchFinalOutbox.find((candidate) =>
          candidate.nextAttemptAt <= at
          && !tried.has(candidate.key)
          && !remoteTerminalWatchFinalInFlight.has(candidate.key));
        if (!entry) return;
        tried.add(entry.key);
        if (at - entry.firstQueuedAt >= GIVE_UP_AFTER_MS) {
          remoteTerminalWatchFinalOutbox = remoteTerminalWatchFinalOutbox.filter((candidate) => candidate.key !== entry.key);
          saveRemoteTerminalWatchFinalOutbox();
          continue;
        }
        remoteTerminalWatchFinalInFlight.add(entry.key);
        try {
          const result = await deliverRemoteTerminalWatchWake({
            machineKey: entry.machineKey,
            wakeToken: entry.wakeToken,
            payload: entry.payload,
          });
          if (result === "delivered" || result === "parent_gone" || result === "refused") {
            remoteTerminalWatchFinalOutbox = remoteTerminalWatchFinalOutbox.filter((candidate) => candidate.key !== entry.key);
          } else {
            entry.attempts += 1;
            entry.nextAttemptAt = now() + Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** Math.max(0, entry.attempts - 1));
          }
          saveRemoteTerminalWatchFinalOutbox();
        } finally {
          remoteTerminalWatchFinalInFlight.delete(entry.key);
        }
      }
    };
    remoteTerminalWatchFinalPump = run().finally(() => {
      remoteTerminalWatchFinalPump = null;
    });
    return remoteTerminalWatchFinalPump;
  };

  const enqueueRemoteTerminalWatchFinalWake = (target: {
    machineKey: string;
    wakeToken: string;
    payload: RemoteTerminalWatchWakePayload;
  }): void => {
    if (!target.payload.finalReason) return;
    const key = `${target.payload.grantId}:${target.payload.seq}`;
    if (remoteTerminalWatchFinalOutbox.some((entry) => entry.key === key)) return;
    const at = now();
    remoteTerminalWatchFinalOutbox = [
      ...remoteTerminalWatchFinalOutbox,
      {
        key,
        machineKey: target.machineKey,
        wakeToken: target.wakeToken,
        payload: { ...target.payload, mayWakeCloud: true },
        attempts: 0,
        firstQueuedAt: at,
        nextAttemptAt: at,
      },
    ].slice(-MAX_REMOTE_TERMINAL_WATCH_FINAL_OUTBOX);
    saveRemoteTerminalWatchFinalOutbox();
    void pumpRemoteTerminalWatchFinalOutbox();
  };

  const normalizeMachineLabel = (value: string): string =>
    value.trim().toLowerCase().replace(/[\u2018\u2019\u02bc]/g, "'");

  const matchesMachineSelector = (
    grant: Pick<RemoteTerminalWatchGrantRecord, "machineKey" | "machineName">,
    selector: { machineKey?: string | null; machine?: string | null },
  ): boolean => {
    const key = selector.machineKey?.trim() || null;
    if (key) return grant.machineKey === key;
    const raw = selector.machine?.trim() || null;
    if (!raw) return true;
    const norm = normalizeMachineLabel(raw);
    return normalizeMachineLabel(grant.machineKey) === norm || normalizeMachineLabel(grant.machineName) === norm;
  };

  const reserveProvisionalRemoteTerminalWatch = (input: {
    grantId: string;
    wakeToken: string;
    callerChatSessionId: string;
    callerScope: ExternalChatScope | null;
    machineKey: string;
    machineName: string;
    terminalId: string;
    armedByPtyId?: boolean;
    match: string | null;
    armedBy: "agent" | "user";
    lifetimeMs: number;
    maxTotal?: number;
    localActiveCount?: number;
    excludeMachine?: string | null;
    excludeMachineKey?: string | null;
  }): "ok" | "limit" | "save_failed" => {
    const at = now();
    const res = withRemoteWatchGrantsLock<"ok" | "limit">(() => {
      if (typeof input.maxTotal === "number") {
        const exTerminalId = input.armedByPtyId ? null : (input.terminalId.trim() || null);
        const exKey = input.excludeMachineKey?.trim() || (input.machineKey.startsWith("pending:") ? null : input.machineKey);
        const exMachine = input.excludeMachine?.trim() || input.machineName;
        const activeRemote = remoteTerminalWatchGrants.filter((grant) => {
          if (grant.retiredAtMs != null || grant.callerChatSessionId !== input.callerChatSessionId) return false;
          if (grant.grantId === input.grantId) return false;
          if (exTerminalId && grant.terminalId === exTerminalId && matchesMachineSelector(grant, { machineKey: exKey, machine: exMachine })) {
            return false;
          }
          return true;
        }).length;
        if ((input.localActiveCount ?? 0) + activeRemote >= input.maxTotal) {
          return { save: false, result: "limit" };
        }
      }
      const nextOrder = remoteTerminalWatchGrants.reduce((max, entry) => Math.max(max, entry.armOrder), 0) + 1;
      remoteTerminalWatchGrants = remoteTerminalWatchGrants.filter((entry) => entry.grantId !== input.grantId);
      remoteTerminalWatchGrants.push({
        grantId: input.grantId,
        watchId: null,
        wakeToken: input.wakeToken,
        callerChatSessionId: input.callerChatSessionId,
        armedCallerChatSessionId: input.callerChatSessionId,
        callerScope: input.callerScope,
        machineKey: input.machineKey,
        machineName: input.machineName.trim() || input.machineKey,
        projectId: null,
        terminalId: input.terminalId.trim(),
        ...(input.armedByPtyId ? { armedByPtyId: true as const } : {}),
        terminalTitle: "Terminal",
        match: input.match,
        armedBy: input.armedBy,
        armOrder: nextOrder,
        startedAtMs: at,
        expiresAtMs: at + input.lifetimeMs,
        lastSeq: 0,
        wakeCount: 0,
        lastWokeAtMs: null,
        wakeTimesMs: [],
        bytesSeen: 0,
        retiredAtMs: null,
        stopReason: null,
        updatedAtMs: at,
      });
      return { save: true, result: "ok" };
    });
    if (!res.ok) return "save_failed";
    if (res.result === "limit") return "limit";
    if (!res.saved) {
      // Never leak an unpersisted provisional reservation in memory when persist failed.
      remoteTerminalWatchGrants = remoteTerminalWatchGrants.filter((entry) => entry.grantId !== input.grantId);
      return "save_failed";
    }
    return "ok";
  };

  const updateProvisionalRemoteTerminalWatchTarget = (input: {
    grantId: string;
    machineKey: string;
    machineName: string;
  }): void => {
    const at = now();
    const apply = (): boolean => {
      const grant = remoteTerminalWatchGrants.find((entry) => entry.grantId === input.grantId);
      if (!grant || grant.retiredAtMs != null) return false;
      grant.machineKey = input.machineKey;
      grant.machineName = input.machineName.trim() || input.machineKey;
      grant.updatedAtMs = Math.max(at, grant.updatedAtMs + 1);
      return true;
    };
    const res = withRemoteWatchGrantsLock(() => ({ save: apply(), result: true }));
    if (!res.ok && apply()) remoteTerminalWatchesDirty = true;
  };

  const createProvisionalRemoteTerminalWatch = (input: {
    grantId: string;
    wakeToken: string;
    callerChatSessionId: string;
    callerScope: ExternalChatScope | null;
    machineKey: string;
    machineName: string;
    terminalId: string;
    armedByPtyId?: boolean;
    match: string | null;
    armedBy: "agent" | "user";
    lifetimeMs: number;
  }): boolean => reserveProvisionalRemoteTerminalWatch(input) === "ok";

  /**
   * Records what the other machine armed. A watch stopped or replaced here
   * while that machine was still arming it is live there with nobody
   * listening, so it is stopped there too, and the answer says so: the caller
   * must not be told the watch is active.
   */
  const finalizeRemoteTerminalWatch = (input: {
    grantId: string;
    watchId: string;
    machineKey?: string | null;
    machineName?: string | null;
    projectId: string | null;
    projectName?: string | null;
    projectRootPath?: string | null;
    terminalId: string;
    terminalTitle: string;
    match: string | null;
    startedAtMs?: number;
    expiresAtMs: number;
  }): { status: "active" } | { status: "stopped"; stopReason: TerminalWatchStopReason | null } => {
    const at = now();
    const apply = (): RemoteTerminalWatchGrantRecord | null => {
      const grant = remoteTerminalWatchGrants.find((entry) => entry.grantId === input.grantId);
      if (!grant) return null;
      if (input.machineKey?.trim()) grant.machineKey = input.machineKey.trim();
      if (!isSafeTerminalWatchId(input.watchId) || !isSafeTerminalWatchId(input.terminalId)) {
        grant.retiredAtMs = grant.retiredAtMs ?? at;
        grant.stopReason = grant.stopReason ?? "delivery_failed";
        grant.updatedAtMs = Math.max(at, grant.updatedAtMs + 1);
        return { ...grant };
      }
      const isStrictlyNewerArm = (a: RemoteTerminalWatchGrantRecord, b: RemoteTerminalWatchGrantRecord): boolean =>
        a.startedAtMs > b.startedAtMs || (a.startedAtMs === b.startedAtMs && a.armOrder > b.armOrder);
      if (grant.retiredAtMs == null) {
        const supersededByNewer = remoteTerminalWatchGrants.some((other) =>
          other.grantId !== grant.grantId
          && other.retiredAtMs == null
          && other.watchId != null
          && other.callerChatSessionId === grant.callerChatSessionId
          && other.machineKey === grant.machineKey
          && other.terminalId === input.terminalId
          && isStrictlyNewerArm(other, grant));
        if (supersededByNewer) {
          grant.retiredAtMs = at;
          grant.stopReason = "replaced";
        }
        for (const other of remoteTerminalWatchGrants) {
          if (
            !supersededByNewer
            && other.grantId !== grant.grantId
            && other.retiredAtMs == null
            && other.callerChatSessionId === grant.callerChatSessionId
            && other.machineKey === grant.machineKey
            && other.terminalId === input.terminalId
            && isStrictlyNewerArm(grant, other)
          ) {
            other.retiredAtMs = at;
            other.stopReason = "replaced";
            other.updatedAtMs = Math.max(at, other.updatedAtMs + 1);
          }
        }
      }
      grant.watchId = input.watchId;
      if (input.machineName?.trim()) grant.machineName = input.machineName.trim();
      grant.projectId = input.projectId;
      if (input.projectName?.trim()) grant.projectName = input.projectName.trim();
      if (input.projectRootPath?.trim()) grant.projectRootPath = input.projectRootPath.trim();
      grant.terminalId = input.terminalId;
      grant.terminalTitle = sanitizeTerminalWatchTitle(input.terminalTitle);
      // Keep caller's authoritative `match` and provisional `startedAtMs`/`armOrder`.
      grant.expiresAtMs = input.expiresAtMs;
      grant.updatedAtMs = Math.max(at, grant.updatedAtMs + 1);
      return { ...grant };
    };
    const res = withRemoteWatchGrantsLock(() => {
      const applied = apply();
      return { save: applied != null, result: applied };
    });
    const grant = res.ok ? res.result : apply();
    if (!res.ok && grant) remoteTerminalWatchesDirty = true;
    // No record of it here at all: its wakes would be refused, so it is no live watch.
    if (!grant) return { status: "stopped", stopReason: null };
    if (grant.retiredAtMs != null) {
      logger?.info("cross_scope_chats.remote_terminal_watch_armed_after_stop", {
        grantId: grant.grantId,
        machineKey: grant.machineKey,
        stopReason: grant.stopReason,
      });
      sendBestEffortRemoteUnwatch(grant);
      return { status: "stopped", stopReason: grant.stopReason };
    }
    notifyRemoteWatchChatChanged(grant.callerChatSessionId, grant.callerScope);
    return { status: "active" };
  };

  const retireRemoteTerminalWatch = (
    grantId: string,
    reason: TerminalWatchStopReason,
    options?: { notifyTarget?: boolean; expectedOwner?: string; onlyIfProvisional?: boolean },
  ): "retired" | "owner_changed" | "skipped" => {
    const at = now();
    const apply = (): { status: "retired" | "owner_changed" | "skipped"; changed: boolean; grantSnapshot: RemoteTerminalWatchGrantRecord | null } => {
      const grant = remoteTerminalWatchGrants.find((entry) => entry.grantId === grantId);
      if (!grant) return { status: "skipped", changed: false, grantSnapshot: null };
      if (options?.expectedOwner && grant.callerChatSessionId !== options.expectedOwner) {
        return { status: "owner_changed", changed: false, grantSnapshot: null };
      }
      if (options?.onlyIfProvisional && grant.watchId != null) {
        return { status: "skipped", changed: false, grantSnapshot: null };
      }
      const wasActive = grant.retiredAtMs == null;
      if (wasActive) {
        grant.retiredAtMs = at;
        grant.stopReason = reason;
        grant.updatedAtMs = Math.max(at, grant.updatedAtMs + 1);
      }
      return { status: "retired", changed: wasActive, grantSnapshot: { ...grant } };
    };
    const res = withRemoteWatchGrantsLock(() => {
      const applied = apply();
      return { save: applied.changed, result: applied };
    });
    const applied = res.ok ? res.result : (() => {
      const fallback = apply();
      if (fallback.changed) remoteTerminalWatchesDirty = true;
      return fallback;
    })();
    if (!applied.grantSnapshot) return applied.status;
    if (applied.changed && applied.grantSnapshot.watchId) {
      notifyRemoteWatchChatChanged(applied.grantSnapshot.callerChatSessionId, applied.grantSnapshot.callerScope);
    }
    if (options?.notifyTarget) sendBestEffortRemoteUnwatch(applied.grantSnapshot);
    return applied.status;
  };

  const retireMatchingRemoteTerminalWatches = (input: {
    machineKey?: string | null;
    machine?: string | null;
    callerChatSessionId: string;
    projectId?: string | null;
    grantIds?: readonly string[];
    watchIds?: readonly string[];
    watchId?: string | null;
    grantId?: string | null;
    terminalId?: string | null;
    groups?: ReadonlyArray<{ projectId: string | null; callerChatSessionId: string }>;
  }): number => {
    const at = now();
    const projectId = input.projectId?.trim() || null;
    const grantIdSet = input.grantIds !== undefined ? new Set(input.grantIds.map((id) => id.trim()).filter(Boolean)) : null;
    const watchIdSet = input.watchIds?.length ? new Set(input.watchIds.map((id) => id.trim()).filter(Boolean)) : null;
    const machineKey = input.machineKey?.trim() || null;
    const machine = input.machine?.trim() || null;
    const watchId = input.watchId?.trim() || null;
    const grantId = input.grantId?.trim() || null;
    const terminalId = input.terminalId?.trim() || null;
    const groupKeys = input.groups
      ? new Set(input.groups.map((g) => `${g.projectId ?? ""}\0${g.callerChatSessionId}`))
      : null;
    const apply = (): { changed: number; touched: Array<[string, ExternalChatScope | null]> } => {
      let changed = 0;
      const touched = new Map<string, ExternalChatScope | null>();
      for (const grant of remoteTerminalWatchGrants) {
        if (grant.retiredAtMs != null) continue;
        if (!matchesMachineSelector(grant, { machineKey, machine })) continue;
        if (grant.callerChatSessionId !== input.callerChatSessionId && !grant.formerCallers?.includes(input.callerChatSessionId)) continue;
        if (projectId && grant.projectId !== projectId) continue;
        if (groupKeys) {
          const owner = grant.armedCallerChatSessionId || grant.callerChatSessionId;
          const key = `${grant.projectId ?? ""}\0${owner}`;
          if (!groupKeys.has(key)) continue;
        }
        if (grantIdSet || watchIdSet) {
          const matchedGrant = grantIdSet ? grantIdSet.has(grant.grantId) : false;
          const matchedWatch = watchIdSet ? Boolean(grant.watchId && watchIdSet.has(grant.watchId)) : false;
          if (!matchedGrant && !matchedWatch) continue;
        } else {
          if (watchId && grant.watchId !== watchId && grant.grantId !== watchId) continue;
          if (grantId && grant.grantId !== grantId) continue;
          if (terminalId && grant.terminalId !== terminalId) continue;
        }
        grant.retiredAtMs = at;
        grant.stopReason = "unwatched";
        grant.updatedAtMs = Math.max(at, grant.updatedAtMs + 1);
        changed += 1;
        touched.set(grant.callerChatSessionId, grant.callerScope);
      }
      return { changed, touched: [...touched.entries()] };
    };
    const res = withRemoteWatchGrantsLock(() => {
      const applied = apply();
      return { save: applied.changed > 0, result: applied };
    });
    const applied = res.ok ? res.result : (() => {
      const fallback = apply();
      if (fallback.changed > 0) remoteTerminalWatchesDirty = true;
      return fallback;
    })();
    if (applied.changed > 0) {
      for (const [chatId, scope] of applied.touched) notifyRemoteWatchChatChanged(chatId, scope);
    }
    return applied.changed;
  };

  const findRemoteTerminalWatchGrant = (input: {
    callerChatSessionId: string;
    machine?: string | null;
    machineKey?: string | null;
    watchId?: string | null;
    grantId?: string | null;
    terminalId?: string | null;
  }): Readonly<RemoteTerminalWatchGrantRecord> | null => {
    const caller = input.callerChatSessionId.trim();
    if (!caller) return null;
    const watchId = input.watchId?.trim() || null;
    const grantId = input.grantId?.trim() || null;
    const terminalId = input.terminalId?.trim() || null;
    mergeRemoteTerminalWatchGrantsFromDisk();
    return remoteTerminalWatchGrants.find((grant) => {
      if (grant.retiredAtMs != null) return false;
      if (grant.callerChatSessionId !== caller) return false;
      if (!matchesMachineSelector(grant, { machineKey: input.machineKey, machine: input.machine })) return false;
      if (grantId && grant.grantId !== grantId) return false;
      if (watchId && grant.watchId !== watchId && grant.grantId !== watchId) return false;
      if (terminalId && grant.terminalId !== terminalId) return false;
      return true;
    }) ?? null;
  };

  const listActiveRemoteTerminalWatchGrants = (input: {
    callerChatSessionId: string;
    machine?: string | null;
    machineKey?: string | null;
    /**
     * Also the ones stopped here before their time was up. A stop made while
     * that computer was offline never reached it, so its watch may still run
     * and count toward the chat's limit there.
     */
    includeRetiredUnexpired?: boolean;
  }): ReadonlyArray<Readonly<RemoteTerminalWatchGrantRecord>> => {
    const caller = input.callerChatSessionId.trim();
    if (!caller) return [];
    mergeRemoteTerminalWatchGrantsFromDisk();
    const at = now();
    return remoteTerminalWatchGrants.filter((grant) =>
      (grant.retiredAtMs == null || (input.includeRetiredUnexpired === true && grant.expiresAtMs > at))
      && grant.callerChatSessionId === caller
      && matchesMachineSelector(grant, { machineKey: input.machineKey, machine: input.machine }));
  };

  const retireRemoteTerminalWatchesForChat = (chatSessionId: string): void => {
    const target = chatSessionId.trim();
    if (!target) return;
    const at = now();
    const moved = movedChatOfDeletedCopy(target);
    const reason: TerminalWatchStopReason = moved ? "chat_moved" : "chat_gone";
    const apply = (): RemoteTerminalWatchGrantRecord[] => {
      const toStop: RemoteTerminalWatchGrantRecord[] = [];
      for (const grant of remoteTerminalWatchGrants) {
        if (grant.retiredAtMs != null) continue;
        // Match ONLY the current owner — after Lead->Scout rebind, deleting the old
        // Lead must NOT retire watches that already transferred to the Scout.
        if (grant.callerChatSessionId !== target) continue;
        grant.retiredAtMs = at;
        grant.stopReason = reason;
        grant.updatedAtMs = Math.max(at, grant.updatedAtMs + 1);
        toStop.push({ ...grant });
      }
      return toStop;
    };
    const res = withRemoteWatchGrantsLock(() => {
      const stopped = apply();
      return { save: stopped.length > 0, result: stopped };
    });
    const toStop = res.ok ? res.result : (() => {
      const fallback = apply();
      if (fallback.length > 0) remoteTerminalWatchesDirty = true;
      return fallback;
    })();
    if (!toStop.length) return;
    for (const grant of toStop) {
      if (moved && grant.watchId && isSafeTerminalWatchId(grant.terminalId)) {
        const notice = hostMessageWake({
          reason: "chat_wait",
          forwardId: `terminal-watch-moved:${grant.grantId}`,
          title: `Terminal watch on ${grant.machineName}`,
          text: `Your terminal watch on "${sanitizeTerminalWatchTitle(grant.terminalTitle)}" (terminal ${grant.terminalId} on ${grant.machineName}) ended because this chat moved to another machine. Re-arm it here if you still need it:\n\`daex terminal watch ${grant.terminalId} --machine ${JSON.stringify(grant.machineName)}${grant.match ? ` --match ${JSON.stringify(grant.match)}` : ""}\``,
          projectRoot: moved.projectRoot,
        });
        if (notice) routePastDeletedCopy(router, target, notice, moved.projectRoot);
      }
      sendBestEffortRemoteUnwatch(grant);
    }
  };

  const countActiveRemoteTerminalWatches = (
    chatSessionId: string,
    excluding?: { machine?: string | null; machineKey?: string | null; terminalId?: string | null },
  ): number => {
    const target = chatSessionId.trim();
    if (!target) return 0;
    const exTerminalId = excluding?.terminalId?.trim() || null;
    const hasMachineEx = Boolean(excluding?.machineKey?.trim() || excluding?.machine?.trim());
    mergeRemoteTerminalWatchGrantsFromDisk();
    return remoteTerminalWatchGrants.filter((grant) => {
      if (grant.retiredAtMs != null || grant.callerChatSessionId !== target) return false;
      if (exTerminalId && hasMachineEx && grant.terminalId === exTerminalId && matchesMachineSelector(grant, {
        machineKey: excluding?.machineKey,
        machine: excluding?.machine,
      })) {
        return false;
      }
      return true;
    }).length;
  };

  const listRemoteTerminalWatches = (args: TerminalListWatchesArgs = {}): TerminalWatchSummary[] => {
    const chatSessionId = args?.chatSessionId?.trim() || null;
    const terminalId = args?.terminalId?.trim() || null;
    mergeRemoteTerminalWatchGrantsFromDisk();
    return remoteTerminalWatchGrants
      .filter((grant) =>
        grant.retiredAtMs == null
        && grant.watchId != null
        && (!chatSessionId || grant.callerChatSessionId === chatSessionId)
        && (!terminalId || grant.terminalId === terminalId))
      .sort((a, b) => b.startedAtMs - a.startedAtMs)
      .map(summarizeRemoteTerminalWatch);
  };

  const unwatchRemoteTerminalWatches = (args: TerminalUnwatchArgs): TerminalWatchSummary[] => {
    const watchId = args?.watchId?.trim() || null;
    const grantId = args?.grantId?.trim() || null;
    const grantIds = args?.grantIds ? new Set(args.grantIds.map((id) => id.trim()).filter(Boolean)) : null;
    const terminalId = args?.terminalId?.trim() || null;
    const chatSessionId = args?.chatSessionId?.trim() || null;
    if (!watchId && !grantId && !grantIds && !chatSessionId) return [];
    const at = now();
    const apply = (): { matched: RemoteTerminalWatchGrantRecord[]; touched: Array<[string, ExternalChatScope | null]> } => {
      const matched = remoteTerminalWatchGrants.filter((grant) => {
        if (grant.retiredAtMs != null || grant.watchId == null) return false;
        if (watchId && grant.watchId !== watchId && grant.grantId !== watchId) return false;
        if (grantId && grant.grantId !== grantId) return false;
        if (grantIds && !grantIds.has(grant.grantId)) return false;
        if (chatSessionId && grant.callerChatSessionId !== chatSessionId) return false;
        if (terminalId && grant.terminalId !== terminalId) return false;
        return true;
      });
      const touched = new Map<string, ExternalChatScope | null>();
      for (const grant of matched) {
        grant.retiredAtMs = at;
        grant.stopReason = "unwatched";
        grant.updatedAtMs = Math.max(at, grant.updatedAtMs + 1);
        touched.set(grant.callerChatSessionId, grant.callerScope);
      }
      return { matched: matched.map((g) => ({ ...g })), touched: [...touched.entries()] };
    };
    const res = withRemoteWatchGrantsLock(() => {
      const applied = apply();
      return { save: applied.matched.length > 0, result: applied };
    });
    const applied = res.ok ? res.result : (() => {
      const fallback = apply();
      if (fallback.matched.length > 0) remoteTerminalWatchesDirty = true;
      return fallback;
    })();
    if (!applied.matched.length) return [];
    for (const [chatId, scope] of applied.touched) notifyRemoteWatchChatChanged(chatId, scope);
    for (const grant of applied.matched) sendBestEffortRemoteUnwatch(grant);
    return applied.matched.map(summarizeRemoteTerminalWatch);
  };

  const isConcreteFinalReason = (reason: TerminalWatchStopReason | null): boolean =>
    reason === "terminal_exited" || reason === "expired" || reason === "machine_restarted";

  type DeliveryClaimResult =
    | { status: "claimed"; owner: string }
    | { status: "already_delivered" | "in_flight" | "owner_changed" | "refused" };

  /**
   * Cross-brain delivery reservation under the grant file lock so two brains sharing
   * one home never deliver the same wake `seq` or synthesize duplicate `watch_lost` wakes.
   * Transient lock/IO failures return `"in_flight"` (never `"refused"`).
   */
  const claimRemoteTerminalWatchDelivery = (
    grantId: string,
    claim: { kind: "wake"; seq: number; finalReason: TerminalWatchStopReason | null; expectedOwner: string } | { kind: "watch_lost"; expectedOwner: string },
  ): DeliveryClaimResult => {
    const at = now();
    const owner = randomUUID();
    const res = withRemoteWatchGrantsLock<DeliveryClaimResult>(() => {
      const grant = remoteTerminalWatchGrants.find((entry) => entry.grantId === grantId);
      if (!grant) return { save: false, result: { status: "refused" } };
      if (grant.callerChatSessionId !== claim.expectedOwner) {
        return { save: false, result: { status: "owner_changed" } };
      }
      if (claim.kind === "wake") {
        if (claim.seq <= grant.lastSeq) return { save: false, result: { status: "already_delivered" } };
        const allowedLateFinal = grant.retiredAtMs != null && grant.stopReason === "watch_lost" && isConcreteFinalReason(claim.finalReason);
        if (grant.retiredAtMs != null && !allowedLateFinal) {
          return { save: false, result: { status: "refused" } };
        }
      } else {
        if (grant.retiredAtMs != null || grant.watchId == null) {
          return { save: false, result: { status: "refused" } };
        }
      }
      if (
        grant.inFlightAtMs != null
        && grant.inFlightKind != null
        && at - grant.inFlightAtMs < REMOTE_TERMINAL_WATCH_IN_FLIGHT_LEASE_MS
      ) {
        return { save: false, result: { status: "in_flight" } };
      }
      const prevOwner = grant.inFlightOwner;
      const prevKind = grant.inFlightKind;
      const prevSeq = grant.inFlightSeq;
      const prevAtMs = grant.inFlightAtMs;
      const prevUpdatedAtMs = grant.updatedAtMs;
      grant.inFlightOwner = owner;
      grant.inFlightKind = claim.kind;
      grant.inFlightSeq = claim.kind === "wake" ? claim.seq : null;
      grant.inFlightAtMs = at;
      grant.updatedAtMs = Math.max(at, grant.updatedAtMs + 1);
      return {
        save: true,
        result: { status: "claimed", owner },
        onPersistFailed: () => {
          if (prevOwner === undefined) delete grant.inFlightOwner;
          else grant.inFlightOwner = prevOwner;
          if (prevKind === undefined) delete grant.inFlightKind;
          else grant.inFlightKind = prevKind;
          if (prevSeq === undefined) delete grant.inFlightSeq;
          else grant.inFlightSeq = prevSeq;
          if (prevAtMs === undefined) delete grant.inFlightAtMs;
          else grant.inFlightAtMs = prevAtMs;
          grant.updatedAtMs = prevUpdatedAtMs;
        },
      };
    });
    if (!res.ok) return { status: "in_flight" };
    if (res.result.status === "claimed" && !res.saved) return { status: "in_flight" };
    return res.result;
  };

  const renewRemoteTerminalWatchDelivery = (grantId: string, owner: string): "renewed" | "lost" | "failed" => {
    const at = now();
    const res = withRemoteWatchGrantsLock<"renewed" | "lost">(() => {
      const grant = remoteTerminalWatchGrants.find((entry) => entry.grantId === grantId);
      if (!grant || grant.inFlightOwner !== owner) return { save: false, result: "lost" };
      const prevAtMs = grant.inFlightAtMs;
      const prevUpdatedAtMs = grant.updatedAtMs;
      grant.inFlightAtMs = at;
      grant.updatedAtMs = Math.max(at, grant.updatedAtMs + 1);
      return {
        save: true,
        result: "renewed",
        onPersistFailed: () => {
          if (prevAtMs === undefined) delete grant.inFlightAtMs;
          else grant.inFlightAtMs = prevAtMs;
          grant.updatedAtMs = prevUpdatedAtMs;
        },
      };
    });
    if (!res.ok) return "failed";
    if (res.result === "renewed" && !res.saved) return "failed";
    return res.result;
  };

  const releaseRemoteTerminalWatchDelivery = (grantId: string, owner: string): void => {
    const at = now();
    const clearIfOwned = (): boolean => {
      const grant = remoteTerminalWatchGrants.find((entry) => entry.grantId === grantId);
      if (!grant || grant.inFlightOwner !== owner) return false;
      delete grant.inFlightOwner;
      delete grant.inFlightKind;
      delete grant.inFlightSeq;
      delete grant.inFlightAtMs;
      grant.updatedAtMs = Math.max(at, grant.updatedAtMs + 1);
      return true;
    };
    const res = withRemoteWatchGrantsLock(() => ({ save: clearIfOwned(), result: true }));
    if (!res.ok && clearIfOwned()) remoteTerminalWatchesDirty = true;
  };

  const withDeliveryLeaseHeartbeat = async <T>(grantId: string, owner: string, fn: () => Promise<T>): Promise<T> => {
    const normalMs = Math.max(1_000, Math.floor(REMOTE_TERMINAL_WATCH_IN_FLIGHT_LEASE_MS / 3));
    const retryMs = 1_000;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const scheduleNext = (delayMs: number): void => {
      if (!active) return;
      timer = setTimeout(() => {
        timer = null;
        if (!active) return;
        const status = renewRemoteTerminalWatchDelivery(grantId, owner);
        if (status === "lost") {
          logger?.warn("cross_scope_chats.remote_terminal_watch_lease_lost", { grantId });
          return;
        }
        scheduleNext(status === "failed" ? retryMs : normalMs);
      }, delayMs);
      timer.unref?.();
    };
    scheduleNext(normalMs);
    try {
      return await fn();
    } finally {
      active = false;
      if (timer) clearTimeout(timer);
    }
  };

  const ensureCommittedSeqDurable = (
    grant: RemoteTerminalWatchGrantRecord,
    payload: RemoteTerminalWatchWakePayload,
  ): ExternalWakeDeliveryResult => {
    if (!remoteTerminalWatchesDirty) return "delivered";
    if (saveRemoteTerminalWatchGrants()) return "delivered";
    const journalSaved = writeRemoteTerminalWatchCommitJournal({
      kind: "wake",
      grantId: payload.grantId,
      seq: payload.seq,
      at: grant.lastWokeAtMs ?? now(),
      watchId: grant.watchId ?? payload.watchId,
      terminalId: grant.terminalId || payload.terminalId,
      terminalTitle: grant.terminalTitle || payload.terminalTitle,
      bytesSinceWake: payload.bytesSinceWake,
      finalReason: grant.stopReason ?? payload.finalReason,
      callerChatSessionId: grant.callerChatSessionId,
      callerScope: grant.callerScope,
    });
    return journalSaved ? "delivered" : "failed";
  };

  const acceptRemoteTerminalWatchWake = async (record: Record<string, unknown>): Promise<ExternalWakeDeliveryResult> => {
    const payload = readRemoteTerminalWatchWakePayload(record.terminalWatch);
    const wakeToken = typeof record.wakeToken === "string" ? record.wakeToken.trim() : "";
    if (!payload || !wakeToken) {
      logger?.warn("cross_scope_chats.remote_terminal_watch_wake_refused", { reason: "malformed" });
      return "refused";
    }
    return await withRemoteTerminalWatchGrantLock(payload.grantId, async (): Promise<ExternalWakeDeliveryResult> => {
      // Merge disk state before inspecting retirement or lastSeq so another brain's
      // unwatch/retirement on this shared home takes effect immediately.
      const mergedInitial = mergeRemoteTerminalWatchGrantsFromDisk();
      const initialGrant = remoteTerminalWatchGrants.find((entry) => entry.grantId === payload.grantId);
      if (!initialGrant) {
        if (!mergedInitial) {
          logger?.warn("cross_scope_chats.remote_terminal_watch_wake_deferred", {
            grantId: payload.grantId,
            reason: "grant_store_unreadable",
          });
          return "failed";
        }
        logger?.warn("cross_scope_chats.remote_terminal_watch_wake_refused", {
          grantId: payload.grantId,
          reason: "unknown_grant",
        });
        return "refused";
      }
      if (!tokensMatch(initialGrant.wakeToken, wakeToken)) {
        logger?.warn("cross_scope_chats.remote_terminal_watch_wake_refused", {
          grantId: payload.grantId,
          reason: "bad_token",
        });
        return "refused";
      }
      // Idempotent retry (including retried final wakes after retirement).
      if (payload.seq <= initialGrant.lastSeq) return ensureCommittedSeqDurable(initialGrant, payload);
      const isDelayedFinalAfterLost = initialGrant.retiredAtMs != null
        && initialGrant.stopReason === "watch_lost"
        && isConcreteFinalReason(payload.finalReason);
      if (initialGrant.retiredAtMs != null && !isDelayedFinalAfterLost) return "refused";
      // Bind terminalId even while provisional whenever armed by terminalId (not --pty).
      if ((!initialGrant.armedByPtyId || initialGrant.watchId != null) && initialGrant.terminalId && payload.terminalId !== initialGrant.terminalId) {
        logger?.warn("cross_scope_chats.remote_terminal_watch_wake_refused", {
          grantId: payload.grantId,
          reason: "terminal_mismatch",
        });
        return "refused";
      }
      const locatedChatId = initialGrant.callerChatSessionId;
      const located = await locateChatBootingIfFound(locatedChatId, initialGrant.callerScope);
      if (located === undefined) return "failed";
      // Re-merge and re-fetch live grant after await (disk merges clone grant objects).
      const mergedBeforeDeliver = mergeRemoteTerminalWatchGrantsFromDisk();
      const grantBeforeDeliver = remoteTerminalWatchGrants.find((entry) => entry.grantId === payload.grantId);
      if (!grantBeforeDeliver) return mergedBeforeDeliver ? "refused" : "failed";
      // If Lead->Scout rebind moved ownership while `locateChatBootingIfFound` awaited,
      // do not check the new chat id against the old Lead's runtime; retry cleanly.
      if (grantBeforeDeliver.callerChatSessionId !== locatedChatId) return "failed";
      if (payload.seq <= grantBeforeDeliver.lastSeq) return ensureCommittedSeqDurable(grantBeforeDeliver, payload);
      const stillAllowedAfterLost = grantBeforeDeliver.retiredAtMs != null
        && grantBeforeDeliver.stopReason === "watch_lost"
        && isConcreteFinalReason(payload.finalReason);
      if (grantBeforeDeliver.retiredAtMs != null && !stillAllowedAfterLost) return "refused";
      if (!located?.runtime.agentChatService) {
        const moved = movedChatOfDeletedCopy(locatedChatId);
        const reason: TerminalWatchStopReason = moved ? "chat_moved" : "chat_gone";
        const retireStatus = retireRemoteTerminalWatch(grantBeforeDeliver.grantId, reason, { expectedOwner: locatedChatId });
        if (retireStatus === "owner_changed") return "failed";
        if (moved) {
          const notice = hostMessageWake({
            reason: "chat_wait",
            forwardId: `terminal-watch-moved:${grantBeforeDeliver.grantId}`,
            title: `Terminal watch on ${grantBeforeDeliver.machineName}`,
            text: `Your terminal watch on "${sanitizeTerminalWatchTitle(grantBeforeDeliver.terminalTitle)}" (terminal ${payload.terminalId} on ${grantBeforeDeliver.machineName}) ended because this chat moved to another machine. Re-arm it here if you still need it:\n\`daex terminal watch ${payload.terminalId} --machine ${JSON.stringify(grantBeforeDeliver.machineName)}${grantBeforeDeliver.match ? ` --match ${JSON.stringify(grantBeforeDeliver.match)}` : ""}\``,
            projectRoot: moved.projectRoot,
          });
          if (notice) routePastDeletedCopy(router, locatedChatId, notice, moved.projectRoot);
        }
        return "parent_gone";
      }
      const row = located.runtime.sessionService.get(locatedChatId);
      if (!row || row.archivedAt) {
        const retireStatus = retireRemoteTerminalWatch(grantBeforeDeliver.grantId, "chat_gone", { expectedOwner: locatedChatId });
        return retireStatus === "owner_changed" ? "failed" : "parent_gone";
      }
      if (located.runtime.agentChatService.getCrossMachineMoveLock?.(locatedChatId, "terminal_watch")) {
        const retireStatus = retireRemoteTerminalWatch(grantBeforeDeliver.grantId, "chat_moved", { expectedOwner: locatedChatId });
        return retireStatus === "owner_changed" ? "failed" : "parent_gone";
      }
      if (!payload.finalReason) {
        try {
          const liveness = await chatLivenessReader(located.runtime.agentChatService)(locatedChatId);
          if (liveness?.status === "active") return "pending";
        } catch {
          // Unknown liveness: deliver normally; chat service queues at turn boundary.
        }
        // Re-verify ownership/retirement/seq after liveness await before posting.
        const mergedAfterLiveness = mergeRemoteTerminalWatchGrantsFromDisk();
        const afterLiveness = remoteTerminalWatchGrants.find((entry) => entry.grantId === payload.grantId);
        if (!afterLiveness) return mergedAfterLiveness ? "refused" : "failed";
        if (afterLiveness.callerChatSessionId !== locatedChatId) return "failed";
        if (payload.seq <= afterLiveness.lastSeq) return ensureCommittedSeqDurable(afterLiveness, payload);
        if (afterLiveness.retiredAtMs != null) return "refused";
      }
      // Atomically claim cross-brain delivery lease so two brains never double-wake.
      const claim = claimRemoteTerminalWatchDelivery(payload.grantId, {
        kind: "wake",
        seq: payload.seq,
        finalReason: payload.finalReason,
        expectedOwner: locatedChatId,
      });
      if (claim.status === "already_delivered") {
        const currentGrant = remoteTerminalWatchGrants.find((entry) => entry.grantId === payload.grantId) ?? grantBeforeDeliver;
        return ensureCommittedSeqDurable(currentGrant, payload);
      }
      if (claim.status === "refused") return "refused";
      if (claim.status !== "claimed") return "failed";

      const at = now();
      const currentForBuild = remoteTerminalWatchGrants.find((entry) => entry.grantId === payload.grantId) ?? grantBeforeDeliver;
      const hourAgo = at - 60 * 60_000;
      const recentWakes = currentForBuild.wakeTimesMs.filter((ts) => ts > hourAgo);
      let effectiveFinalReason = payload.finalReason;
      let hitRateLimit = false;
      if (!effectiveFinalReason && recentWakes.length + 1 >= REMOTE_TERMINAL_WATCH_WAKES_PER_HOUR) {
        effectiveFinalReason = "wake_limit";
        hitRateLimit = true;
      }
      const watchIdForWake = currentForBuild.watchId ?? payload.watchId;
      const wake = buildTerminalWatchWakeMessage({
        watchId: watchIdForWake,
        terminalId: payload.terminalId,
        terminalTitle: payload.terminalTitle,
        // Always use caller's authoritative match filter (never trust target-supplied match).
        match: currentForBuild.match,
        wakeCount: currentForBuild.wakeCount,
        bytesSinceWake: payload.bytesSinceWake,
        droppedChars: payload.droppedChars,
        excerpt: payload.excerpt
          ? { text: payload.excerpt, omittedLines: payload.omittedLines, matchedLines: payload.matchedLines }
          : null,
        excerptIsTail: payload.excerptIsTail,
        finalReason: effectiveFinalReason,
        exitCode: payload.exitCode,
        nowMs: at,
        machineName: currentForBuild.machineName,
      });
      const wakeChatService = located.runtime.agentChatService;
      try {
        await withDeliveryLeaseHeartbeat(payload.grantId, claim.owner, () =>
          wakeChatService.messageSession({
            sessionId: locatedChatId,
            kind: "wake",
            clientSendId: `remote-tw:${payload.grantId}:${payload.seq}`,
            text: wake.text,
            metadata: {
              terminalWatchWake: {
                watchId: watchIdForWake,
                terminalId: payload.terminalId,
                card: wake.card,
              },
            },
          }));
      } catch (error) {
        releaseRemoteTerminalWatchDelivery(payload.grantId, claim.owner);
        // The move may still fail, and then the chat stays here with its watch: that machine asks again.
        if (isChatMoveInFlightError(error)) return payload.finalReason ? "failed" : "pending";
        if (isMovedAwayChatError(error)) {
          const retireStatus = retireRemoteTerminalWatch(currentForBuild.grantId, "chat_moved", { expectedOwner: locatedChatId });
          return retireStatus === "owner_changed" ? "failed" : "parent_gone";
        }
        logger?.warn("cross_scope_chats.remote_terminal_watch_message_failed", {
          grantId: currentForBuild.grantId,
          callerChatSessionId: locatedChatId,
          error: errorMessage(error),
        });
        return "failed";
      }
      // Re-fetch & persist under lock AFTER await; if lock/save fails, write a lock-free atomic
      // commit journal so sibling brains immediately observe completion (no false watch_lost).
      const commitDelivery = (): { changed: boolean; notifyChatId: string | null; unwatchGrant: RemoteTerminalWatchGrantRecord | null } => {
        const liveGrant = remoteTerminalWatchGrants.find((entry) => entry.grantId === payload.grantId);
        if (!liveGrant) return { changed: false, notifyChatId: null, unwatchGrant: null };
        const ownedLease = liveGrant.inFlightOwner === claim.owner;
        if (ownedLease) {
          delete liveGrant.inFlightOwner;
          delete liveGrant.inFlightKind;
          delete liveGrant.inFlightSeq;
          delete liveGrant.inFlightAtMs;
        }
        // Idempotent commit: if another brain already committed this seq after a lease
        // takeover, never double-count wakeCount/bytesSeen.
        if (payload.seq <= liveGrant.lastSeq) {
          if (ownedLease) liveGrant.updatedAtMs = Math.max(at, liveGrant.updatedAtMs + 1);
          return { changed: ownedLease, notifyChatId: null, unwatchGrant: null };
        }
        const liveRecentWakes = liveGrant.wakeTimesMs.filter((ts) => ts > hourAgo);
        if (liveGrant.callerChatSessionId === locatedChatId) {
          liveGrant.callerScope = located.scope;
        }
        liveGrant.watchId ??= payload.watchId;
        if (liveGrant.armedByPtyId || !liveGrant.terminalId) liveGrant.terminalId = payload.terminalId;
        liveGrant.terminalTitle = sanitizeTerminalWatchTitle(payload.terminalTitle);
        liveGrant.lastSeq = Math.max(liveGrant.lastSeq, payload.seq);
        liveGrant.wakeCount += 1;
        liveGrant.lastWokeAtMs = at;
        liveGrant.wakeTimesMs = [...liveRecentWakes, at].slice(-30);
        liveGrant.bytesSeen += payload.bytesSinceWake;
        liveGrant.updatedAtMs = Math.max(at, liveGrant.updatedAtMs + 1);
        if (effectiveFinalReason) {
          liveGrant.retiredAtMs = liveGrant.retiredAtMs ?? at;
          liveGrant.stopReason = effectiveFinalReason;
        }
        return {
          changed: true,
          notifyChatId: liveGrant.callerChatSessionId,
          unwatchGrant: hitRateLimit ? { ...liveGrant } : null,
        };
      };
      const commitRes = withRemoteWatchGrantsLock(() => {
        const committed = commitDelivery();
        return { save: committed.changed, result: committed };
      });
      const durablyCommitted = commitRes.ok && (!commitRes.result.changed || commitRes.saved);
      let journalSaved = false;
      const committed = commitRes.ok ? commitRes.result : (() => {
        const fallback = commitDelivery();
        if (fallback.changed) remoteTerminalWatchesDirty = true;
        return fallback;
      })();
      if (!durablyCommitted) {
        journalSaved = writeRemoteTerminalWatchCommitJournal({
          kind: "wake",
          grantId: payload.grantId,
          seq: payload.seq,
          at,
          watchId: watchIdForWake,
          terminalId: payload.terminalId,
          terminalTitle: payload.terminalTitle,
          bytesSinceWake: payload.bytesSinceWake,
          finalReason: effectiveFinalReason,
          callerChatSessionId: locatedChatId,
          callerScope: located.scope,
        });
        remoteTerminalWatchesDirty = true;
      }
      if (committed.notifyChatId) {
        try {
          located.runtime.sessionService.notifyChanged?.(committed.notifyChatId);
        } catch {
          // Best-effort UI refresh hint.
        }
      }
      if (committed.unwatchGrant) sendBestEffortRemoteUnwatch(committed.unwatchGrant);
      return durablyCommitted || journalSaved ? "delivered" : "failed";
    });
  };

  const checkExpiredRemoteTerminalWatches = async (): Promise<void> => {
    const at = now();
    if (!mergeRemoteTerminalWatchGrantsFromDisk()) return;
    const candidates = remoteTerminalWatchGrants
      .filter((grant) => grant.retiredAtMs == null)
      .map((grant) => ({ grantId: grant.grantId, watchId: grant.watchId, startedAtMs: grant.startedAtMs, expiresAtMs: grant.expiresAtMs }));
    await Promise.allSettled(candidates.map(async (candidate) => {
      if (candidate.watchId == null) {
        if (at - candidate.startedAtMs < REMOTE_TERMINAL_WATCH_PROVISIONAL_TTL_MS) return;
        await withRemoteTerminalWatchGrantLock(candidate.grantId, async () => {
          if (!mergeRemoteTerminalWatchGrantsFromDisk()) return;
          const grant = remoteTerminalWatchGrants.find((entry) => entry.grantId === candidate.grantId);
          if (!grant || grant.retiredAtMs != null || grant.watchId != null) return;
          if (now() - grant.startedAtMs < REMOTE_TERMINAL_WATCH_PROVISIONAL_TTL_MS) return;
          retireRemoteTerminalWatch(candidate.grantId, "watch_lost", { notifyTarget: true, onlyIfProvisional: true });
        });
        return;
      }
      if (at < candidate.expiresAtMs + REMOTE_TERMINAL_WATCH_GRACE_MS) return;
      await withRemoteTerminalWatchGrantLock(candidate.grantId, async () => {
        if (!mergeRemoteTerminalWatchGrantsFromDisk()) return;
        const grant = remoteTerminalWatchGrants.find((entry) => entry.grantId === candidate.grantId);
        if (!grant || grant.retiredAtMs != null || grant.watchId == null) return;
        if (now() < grant.expiresAtMs + REMOTE_TERMINAL_WATCH_GRACE_MS) return;
        const locatedChatId = grant.callerChatSessionId;
        const located = await locateChatBootingIfFound(locatedChatId, grant.callerScope);
        if (located === undefined) return;
        if (!mergeRemoteTerminalWatchGrantsFromDisk()) return;
        const latest = remoteTerminalWatchGrants.find((entry) => entry.grantId === candidate.grantId);
        if (!latest || latest.retiredAtMs != null) return;
        // Rebind moved ownership during lookup: bail cleanly so next pass locates the new owner.
        if (latest.callerChatSessionId !== locatedChatId) return;
        if (!located?.runtime.agentChatService) {
          retireRemoteTerminalWatch(latest.grantId, movedChatOfDeletedCopy(locatedChatId) ? "chat_moved" : "chat_gone", { expectedOwner: locatedChatId });
          return;
        }
        const row = located.runtime.sessionService.get(locatedChatId);
        if (!row || row.archivedAt) {
          retireRemoteTerminalWatch(latest.grantId, "chat_gone", { expectedOwner: locatedChatId });
          return;
        }
        if (located.runtime.agentChatService.getCrossMachineMoveLock?.(locatedChatId, "terminal_watch")) {
          retireRemoteTerminalWatch(latest.grantId, "chat_moved", { expectedOwner: locatedChatId });
          return;
        }
        const claim = claimRemoteTerminalWatchDelivery(latest.grantId, {
          kind: "watch_lost",
          expectedOwner: locatedChatId,
        });
        if (claim.status !== "claimed") return;

        const wakeAt = now();
        const wake = buildTerminalWatchWakeMessage({
          watchId: latest.watchId ?? latest.grantId,
          terminalId: latest.terminalId,
          terminalTitle: latest.terminalTitle,
          match: latest.match,
          wakeCount: latest.wakeCount,
          bytesSinceWake: 0,
          droppedChars: 0,
          excerpt: null,
          finalReason: "watch_lost",
          exitCode: null,
          nowMs: wakeAt,
          machineName: latest.machineName,
        });
        const lostChatService = located.runtime.agentChatService;
        try {
          await withDeliveryLeaseHeartbeat(latest.grantId, claim.owner, () =>
            lostChatService.messageSession({
              sessionId: locatedChatId,
              kind: "wake",
              clientSendId: `remote-tw-lost:${latest.grantId}`,
              text: wake.text,
              metadata: {
                terminalWatchWake: {
                  watchId: latest.watchId ?? latest.grantId,
                  terminalId: latest.terminalId,
                  card: wake.card,
                },
              },
            }));
          const commitLost = (): { changed: boolean; notifyChatId: string | null } => {
            const live = remoteTerminalWatchGrants.find((entry) => entry.grantId === candidate.grantId);
            if (!live) return { changed: false, notifyChatId: null };
            if (live.inFlightOwner === claim.owner) {
              delete live.inFlightOwner;
              delete live.inFlightKind;
              delete live.inFlightSeq;
              delete live.inFlightAtMs;
            }
            if (live.retiredAtMs == null) {
              live.retiredAtMs = wakeAt;
              live.stopReason = "watch_lost";
            }
            live.updatedAtMs = Math.max(wakeAt, live.updatedAtMs + 1);
            return { changed: true, notifyChatId: live.callerChatSessionId };
          };
          const lostRes = withRemoteWatchGrantsLock(() => {
            const committed = commitLost();
            return { save: committed.changed, result: committed };
          });
          const lostDurablyCommitted = lostRes.ok && (!lostRes.result.changed || lostRes.saved);
          const committed = lostRes.ok ? lostRes.result : (() => {
            const fallback = commitLost();
            if (fallback.changed) remoteTerminalWatchesDirty = true;
            return fallback;
          })();
          if (!lostDurablyCommitted) {
            writeRemoteTerminalWatchCommitJournal({
              kind: "watch_lost",
              grantId: latest.grantId,
              at: wakeAt,
            });
            remoteTerminalWatchesDirty = true;
          }
          if (committed.notifyChatId) {
            try {
              located.runtime.sessionService.notifyChanged?.(committed.notifyChatId);
            } catch {
              // Best-effort UI refresh hint.
            }
          }
        } catch (error) {
          releaseRemoteTerminalWatchDelivery(candidate.grantId, claim.owner);
          // Still expired, so the next pass tries again: by then the chat has moved, or the move failed.
          if (isChatMoveInFlightError(error)) return;
          if (isMovedAwayChatError(error)) {
            retireRemoteTerminalWatch(latest.grantId, "chat_moved", { expectedOwner: locatedChatId });
          } else {
            logger?.warn("cross_scope_chats.remote_terminal_watch_lost_wake_failed", {
              grantId: latest.grantId,
              error: errorMessage(error),
            });
          }
        }
      });
    }));
  };

  /**
   * A wake another machine sent for a parent here. Refused unless either:
   * - this brain started that child on that machine for that parent and the
   *   wake carries the token handed over then (`recordRemoteChild`), or
   * - the parent moved here from that machine and the wake carries the
   *   forwarding token confirmed during that move (`recordMovedParentGrant`).
   */
  const acceptRemoteWake = async (payload: unknown): Promise<ExternalWakeDeliveryResult> => {
    const record = asRecord(payload);
    if (record?.card !== undefined) return await acceptRemoteCard(record);
    if (record?.cardAnswer !== undefined) return await acceptRemoteCardAnswer(record);
    if (record?.terminalWatch !== undefined) return await acceptRemoteTerminalWatchWake(record);
    const wake = readExternalParentWake(record?.wake);
    const parentChatSessionId = typeof record?.parentChatSessionId === "string" ? record.parentChatSessionId : "";
    const wakeToken = typeof record?.wakeToken === "string" ? record.wakeToken : "";
    // No child or grant here takes this token: another brain on this home may
    // have recorded one since this brain read the files, so look there before
    // the wake is held or refused.
    if (wake && wakeToken
      && !remoteChildren.some((entry) => entry.childSessionId === wake.childSessionId
        && reportsTo(entry, parentChatSessionId) && tokensMatch(entry.wakeToken, wakeToken))
      && !movedParentGrants.some((entry) => entry.parentChatSessionId === parentChatSessionId && tokensMatch(entry.wakeToken, wakeToken))) {
      mergeChildrenFromDisk();
      mergeGrantsFromDisk();
    }
    const known = wake ? remoteChildren.filter((entry) => entry.childSessionId === wake.childSessionId) : [];
    const child = known.find((entry) => reportsTo(entry, parentChatSessionId));
    if (wake && known.length === 0) {
      const grants = movedParentGrants.filter((entry) => entry.parentChatSessionId === parentChatSessionId);
      if (grants.length > 0) {
        const grant = wakeToken ? grants.find((entry) => tokensMatch(entry.wakeToken, wakeToken)) : undefined;
        if (!grant) {
          // Not a forwarded report: maybe the moved parent's own new remote
          // child, whose create has not returned here yet. Held like any
          // unknown child below; a token that never matches runs out at 24 h.
          logger?.info("cross_scope_chats.remote_wake_unmatched", {
            parentChatSessionId,
            childSessionId: wake.childSessionId,
            movedParent: true,
          });
          return "pending";
        }
        if (now() - grant.usedAt > REMOTE_CHILD_TOUCH_MS) {
          grant.usedAt = now();
          saveMovedParentGrants();
        }
        // The child may have run on a third machine (the source only forwarded
        // it): the completion's own machine wins over the grant's.
        const childMachineName = wake.spawnCompletion.childMachineName?.trim() || grant.sourceMachineName;
        return await deliverLocally(parentChatSessionId, {
          ...wake,
          wakeText: withReadHint(wake.wakeText, wake.childSessionId, childMachineName),
          spawnCompletion: { ...wake.spawnCompletion, childMachineName },
        }, grant.parentScope);
      }
      // A child this brain does not know YET is not refused: its create may
      // still be on its way back here while its first, fast turn already
      // reported. The sender retries; a wake for a child that never appears
      // runs out with the sender's 24 h limit.
      return "pending";
    }
    // A child of a parent that moved here may report with the move's forwarding
    // token instead of its own (its machine names the moved parent that way):
    // a grant from that same machine vouches for it.
    const vouching = child && wakeToken && !tokensMatch(child.wakeToken, wakeToken)
      ? movedParentGrants.find((grant) => grant.parentChatSessionId === parentChatSessionId
        && grant.sourceMachineKey === child.machineKey
        && tokensMatch(grant.wakeToken, wakeToken))
      : undefined;
    const tokenOk = Boolean(child && wakeToken && (vouching || tokensMatch(child.wakeToken, wakeToken)));
    // A grant still in use stays fresh, like a child record: it must not age out under live reports.
    if (vouching && now() - vouching.usedAt > REMOTE_CHILD_TOUCH_MS) {
      vouching.usedAt = now();
      saveMovedParentGrants();
    }
    if (!wake || !child || !wakeToken || !tokenOk) {
      logger?.warn("cross_scope_chats.remote_wake_refused", {
        parentChatSessionId,
        childSessionId: wake?.childSessionId ?? null,
      });
      return "refused";
    }
    // Before the delivery: the parent it wakes counts who is still at work.
    // Waiting on the person, or reporting mere progress, is not the end.
    noteRemoteChildWorking(child.childSessionId, Boolean(wake.notice) || wake.spawnCompletion.quietProgress === true);
    bindFromReport(child, record?.fromMachineKey);
    // Its turn ended: a card whose resolution was lost on the way is not open any more.
    if (!wake.notice && wake.spawnCompletion.quietProgress !== true) {
      const wakeQueuedAt = typeof wake.giveUpAt === "number" ? wake.giveUpAt - GIVE_UP_AFTER_MS : null;
      await closeRemoteCards(child.parentChatSessionId, child.childSessionId, wake.spawnCompletion.childTurnId, {
        parentScope: child.parentScope,
        wakeQueuedAt,
      });
    }
    return await deliverLocally(child.parentChatSessionId, {
      ...wake,
      wakeText: withReadHint(wake.wakeText, child.childSessionId, child.machineName),
      spawnCompletion: { ...wake.spawnCompletion, childMachineName: child.machineName },
    }, child.parentScope);
  };

  /** The sender proved it holds the child's token; it may name its machine only where none is known yet. */
  const bindFromReport = (child: RemoteChildRecord, fromMachineKey: unknown): void => {
    if (!child.machineKey && typeof fromMachineKey === "string" && fromMachineKey.trim()) {
      bindRemoteChild(child.childSessionId, { machineKey: fromMachineKey.trim(), started: true });
      return;
    }
    if (child.provisioning) markRemoteChildStarted(child.childSessionId);
  };

  /** A card ended while the project of its parent is closed, so that chat cannot say it where it passed the card on. */
  const closePassedOnCard = (event: ExternalChildPendingInputEvent): void => {
    if (event.kind !== "resolved") return;
    const childSessionId = event.parentSessionId.trim();
    const childItemId = mirroredChildCardItemId(event.childSessionId, event.childItemId);
    const parentSessionId = [...activeMirroredCards.values()]
      .find((card) => card.childSessionId === childSessionId && card.childItemId === childItemId)?.parentSessionId
      ?? cardSender?.openParentOf(childSessionId, childItemId);
    if (parentSessionId) router.mirrorChildPendingInput?.({ ...event, parentSessionId, childSessionId, childItemId });
  };

  /** Shows (or closes) a mirrored card in the parent, when its scope is open; an opening one reads `activeMirroredCards`. */
  const showMirroredCard = async (event: ExternalChildPendingInputEvent, parentScope: ExternalChatScope | null): Promise<void> => {
    const key = mirroredCardKey(event.parentSessionId, event.childSessionId, event.childItemId);
    const clearShown = (): void => {
      const active = activeMirroredCards.get(key);
      if (active) delete active.shownRuntime;
    };
    try {
      const located = await locateChat(event.parentSessionId, { boot: false, hint: parentScope });
      if (event.kind === "open" && !activeMirroredCards.has(key)) return;
      const service = located?.runtime.agentChatService;
      if (!located || !service?.receiveExternalChildPendingInput) {
        if (event.kind === "open") clearShown();
        else closePassedOnCard(event);
        return;
      }
      const accepted: boolean | void = service.receiveExternalChildPendingInput(event);
      if (event.kind === "open") {
        const active = activeMirroredCards.get(key);
        if (accepted !== false && active) {
          active.shownRuntime = new WeakRef(located.runtime);
        } else {
          clearShown();
        }
      }
    } catch (error) {
      if (event.kind === "open") clearShown();
      logger?.warn("cross_scope_chats.mirror_child_card_failed", { childSessionId: event.childSessionId, kind: event.kind, error: errorMessage(error) });
    }
  };

  /**
   * Closes mirrored cards of a remote child:
   * - Explicit answer (`options.childItemId`): closes that exact card regardless of `childTurnId`.
   * - Turn completion (`!options.childItemId`): closes cards when any of:
   *   1. `endedTurnId` or `open.childTurnId` is absent, or `open.childTurnId === endedTurnId`, and the
   *      card is not one that waits past its own turn ("Where should iPhone work run?") or one the
   *      child only passes on for a chat below it, whose turn goes on;
   *   2. `pendingAnsweredMirroredCards.has(key)` (the parent already answered this card into `"pending"`,
   *      so any subsequent child turn completion closes it even on a new turn ID after restart/sleep);
   *   3. `open` has gone unrefreshed past `STALE_REMOTE_CARD_MS` (longer than the child's repeat-open
   *      heartbeat, meaning the child is no longer waiting on it) AND the completion wake was not queued
   *      before the card opened (`wakeQueuedAt === null || wakeQueuedAt >= open.openedAt`).
   * Turn IDs are opaque provider strings and are never parsed as dates.
   */
  const closeRemoteCards = async (
    parentSessionId: string,
    childSessionId: string,
    endedTurnId: string | undefined,
    options?: {
      childItemId?: string;
      resolution?: Extract<ExternalChildPendingInputEvent, { kind: "resolved" }>["resolution"];
      answers?: Record<string, string | string[]>;
      parentScope?: ExternalChatScope | null;
      wakeQueuedAt?: number | null;
    },
  ): Promise<void> => {
    const targetItemId = options?.childItemId;
    const wakeQueuedAt = options?.wakeQueuedAt ?? null;
    const at = now();
    const closings: Promise<void>[] = [];
    for (const [key, open] of [...activeMirroredCards]) {
      if (!open.childMachineKey || open.parentSessionId !== parentSessionId || open.childSessionId !== childSessionId) continue;
      if (targetItemId) {
        if (open.childItemId !== targetItemId) continue;
      } else if (pendingInputRequestOutlivesItsTurn(open.request) || isPassedOnCard(open.childItemId)
        || (endedTurnId && open.childTurnId && open.childTurnId !== endedTurnId)) {
        const staleCard = at - open.lastSeenAt > STALE_REMOTE_CARD_MS
          && (wakeQueuedAt === null || wakeQueuedAt >= open.openedAt);
        if (!pendingAnsweredMirroredCards.has(key) && !staleCard) continue;
      }
      deleteMirroredCard(key);
      closings.push(showMirroredCard({
        kind: "resolved",
        parentSessionId,
        childSessionId,
        childItemId: open.childItemId,
        resolution: options?.resolution ?? "cancelled",
        ...(options?.answers ? { answers: options.answers } : {}),
      }, options?.parentScope ?? null));
    }
    if (closings.length) await Promise.all(closings);
  };

  /** The child's computer is gone: nobody waits for the answer to any card it brought here. */
  const closeCardsOfLostChild = (childSessionId: string): void => {
    for (const [key, card] of [...activeMirroredCards]) {
      if (!card.childMachineKey || card.childSessionId !== childSessionId) continue;
      deleteMirroredCard(key);
      void showMirroredCard({
        kind: "resolved",
        parentSessionId: card.parentSessionId,
        childSessionId,
        childItemId: card.childItemId,
        resolution: "cancelled",
      }, remoteChild(childSessionId)?.parentScope ?? null);
    }
  };

  /** A card of a child this brain started on another machine, by the same proof as its reports. */
  const acceptRemoteCard = async (record: Record<string, unknown>): Promise<ExternalWakeDeliveryResult> => {
    const card = readRemoteCard(record.card);
    const namedParentId = typeof record.parentChatSessionId === "string" ? record.parentChatSessionId : "";
    const wakeToken = typeof record.wakeToken === "string" ? record.wakeToken : "";
    if (!card || !namedParentId || !wakeToken) return "refused";
    if (!remoteChild(card.childSessionId)) mergeChildrenFromDisk();
    const child = remoteChildren.find((entry) => entry.childSessionId === card.childSessionId);
    // Its create may still be on its way back here.
    if (!child) return "pending";
    if (!reportsTo(child, namedParentId) || !tokensMatch(child.wakeToken, wakeToken)) {
      logger?.warn("cross_scope_chats.remote_card_refused", { parentSessionId: namedParentId, childSessionId: card.childSessionId });
      return "refused";
    }
    const parentSessionId = child.parentChatSessionId;
    const trimmedParentId = parentSessionId.trim();
    const key = mirroredCardKey(parentSessionId, card.childSessionId, card.childItemId);
    if (card.kind === "resolved") {
      pendingTombstonedOpens.delete(key);
      bindFromReport(child, record.fromMachineKey);
      const existing = activeMirroredCards.get(key);
      if (deleteMirroredCard(key)) {
        const sanitizedAnswers = card.resolution === "accepted" && existing
          ? sanitizeAnswersForTranscript(existing.request.questions ?? [], card.answers)
          : undefined;
        await showMirroredCard({
          kind: "resolved",
          parentSessionId,
          childSessionId: card.childSessionId,
          childItemId: card.childItemId,
          resolution: card.resolution,
          ...(sanitizedAnswers ? { answers: sanitizedAnswers } : {}),
        }, child.parentScope);
      }
      return "delivered";
    }
    const tombGen = deletedParentGen(trimmedParentId);
    if (tombGen !== undefined) {
      const token = Symbol();
      pendingTombstonedOpens.set(key, token);
      let liveParent: Awaited<ReturnType<typeof locateChat>>;
      let unbootedOnDisk = false;
      let stillCurrent = false;
      try {
        liveParent = await locateChat(trimmedParentId, { boot: false, hint: child.parentScope });
        if (!liveParent?.runtime.agentChatService) {
          unbootedOnDisk = await hasUnbootedScopeOnDisk(trimmedParentId, child.parentScope);
        }
        stillCurrent = pendingTombstonedOpens.get(key) === token;
      } finally {
        if (pendingTombstonedOpens.get(key) === token) pendingTombstonedOpens.delete(key);
      }
      if (!stillCurrent) return "delivered";
      if (isTombstoneSuperseded(trimmedParentId, tombGen)) return "parent_gone";
      if (!liveParent?.runtime.agentChatService) return unbootedOnDisk ? "pending" : "parent_gone";
      clearDeletedParent(trimmedParentId, tombGen);
    } else {
      pendingTombstonedOpens.delete(key);
    }
    bindFromReport(child, record.fromMachineKey);
    if (!child.machineKey) return "pending";
    // Said again every few minutes while open, so a child waiting on the person stays counted.
    // A card it passes on says nothing about its own work.
    if (!isPassedOnCard(card.childItemId)) noteRemoteChildWorking(child.childSessionId, true);
    const existing = activeMirroredCards.get(key);
    if (existing) {
      existing.childMachineKey = child.machineKey;
      existing.lastSeenAt = now();
      const changed = existing.fromPeer !== card.fromPeer || existing.description !== card.description
        || existing.eventKind !== card.eventKind || existing.requestKind !== card.requestKind
        || JSON.stringify(existing.request) !== JSON.stringify(card.request);
      Object.assign(existing, card, { parentSessionId, childProjectRoot: "", fromPeer: card.fromPeer });
      if (changed) delete existing.shownRuntime;
      // Only suppress repeat pushes when the live coordinator runtime already
      // accepted this card; if the parent was promoted/warmed since the first
      // push or its runtime booted/restarted, re-emit cleanly now.
      const located = await locateChat(parentSessionId, { boot: false, hint: child.parentScope });
      if (activeMirroredCards.get(key) !== existing) return "delivered";
      if (!located?.runtime.agentChatService) {
        delete existing.shownRuntime;
        return "delivered";
      }
      if (existing.shownRuntime?.deref() === located.runtime && !changed) return "delivered";
      await showMirroredCard(toMirrorOpenEvent(existing), child.parentScope);
      return "delivered";
    }
    const at = now();
    const active: ActiveMirroredCard = {
      ...card,
      parentSessionId,
      childProjectRoot: "",
      childMachineKey: child.machineKey,
      openedAt: at,
      lastSeenAt: at,
    };
    activeMirroredCards.set(key, active);
    await showMirroredCard(toMirrorOpenEvent(active), child.parentScope);
    return "delivered";
  };

  /** Answers their agent has not taken or refused yet. The same card answered again waits for the first one. */
  const cardAnswersRunning = new Map<string, Promise<"delivered">>();

  /** The person's answer to a card of a child here, given in its parent on another machine. */
  const acceptRemoteCardAnswer = async (record: Record<string, unknown>): Promise<ExternalWakeDeliveryResult> => {
    const answer = readRemoteCardAnswer(record.cardAnswer);
    const wakeToken = typeof record.wakeToken === "string" ? record.wakeToken : "";
    // Only the brain that started this child was given its token.
    const expected = answer ? childWakeToken(answer.childSessionId) : null;
    if (!answer || !wakeToken || !expected || !tokensMatch(expected, wakeToken)) {
      logger?.warn("cross_scope_chats.remote_card_answer_refused", { childSessionId: answer?.childSessionId ?? null });
      return "refused";
    }
    const key = `${answer.childSessionId}\0${answer.childItemId}`;
    let responding = cardAnswersRunning.get(key);
    if (!responding) {
      const located = await locateChatBootingIfFound(answer.childSessionId);
      if (located === undefined) return "failed";
      if (!located?.runtime.agentChatService) return "parent_gone";
      responding = cardAnswersRunning.get(key);
      if (!responding) {
        responding = located.runtime.agentChatService.respondToInput({
          ...answer.response,
          sessionId: answer.childSessionId,
          itemId: answer.childItemId,
        }).then(() => "delivered" as const);
        cardAnswersRunning.set(key, responding);
        const settled = () => { cardAnswersRunning.delete(key); };
        responding.then(settled, settled);
      }
    }
    try {
      // Still running is not taken: the agent can refuse it yet, so the parent keeps the card open.
      return await answerWithin<ExternalWakeDeliveryResult>(responding, CARD_ANSWER_TAKEN_MS, () => "pending");
    } catch (error) {
      if (isChildCardNotWaitingError(error)) return "parent_gone";
      throw error;
    }
  };

  /** The person's answer, sent to the machine the child runs on. Bounded: a dark machine never holds the composer. */
  const answerRemoteCard = async (
    key: string,
    card: ActiveMirroredCard & { childMachineKey: string },
    response: AgentChatRespondToInputArgs,
  ): Promise<void> => {
    const child = remoteChild(card.childSessionId);
    const where = child?.machineName ?? "the other computer";
    if (response.planAction) {
      throw new Error(`Open that chat on ${where} to start its plan in a new chat.`);
    }
    const resolveCurrentTarget = () => {
      const latestChild = remoteChild(card.childSessionId);
      const currentParentId = latestChild?.parentChatSessionId ?? card.parentSessionId;
      const currentKey = mirroredCardKey(currentParentId, card.childSessionId, card.childItemId);
      const currentScope = latestChild?.parentScope ?? child?.parentScope ?? null;
      return { currentParentId, currentKey, currentScope };
    };
    const clearPending = (currentKey: string): void => {
      pendingAnsweredMirroredCards.delete(key);
      if (currentKey !== key) pendingAnsweredMirroredCards.delete(currentKey);
    };
    let result: ExternalWakeDeliveryResult;
    try {
      result = child && deps.deliverRemoteCard
        ? await answerWithin<ExternalWakeDeliveryResult>(deps.deliverRemoteCard(card.childMachineKey, {
            parentChatSessionId: card.parentSessionId,
            wakeToken: child.wakeToken,
            cardAnswer: {
              childSessionId: card.childSessionId,
              childItemId: card.childItemId,
              response: {
                ...(response.decision ? { decision: response.decision } : {}),
                ...(response.answers ? { answers: response.answers } : {}),
                ...(typeof response.responseText === "string" ? { responseText: response.responseText } : {}),
              },
            },
          }), CARD_ANSWER_MAX_MS, () => "failed")
        : "failed";
    } catch (error) {
      const { currentKey } = resolveCurrentTarget();
      clearPending(currentKey);
      throw error;
    }
    const { currentParentId, currentKey, currentScope } = resolveCurrentTarget();
    if (result === "delivered") {
      // Deterministically close the answered card on its current parent (which
      // may have rebound mid-flight): after a child restart/sleep its in-memory
      // mirror tracking is empty, so it may settle without pushing "resolved".
      const resolution = resolutionForResponse(response);
      const sanitizedAnswers = resolution === "accepted"
        ? sanitizeAnswersForTranscript(card.request.questions ?? [], response.answers)
        : undefined;
      await closeRemoteCards(currentParentId, card.childSessionId, undefined, {
        childItemId: card.childItemId,
        resolution,
        ...(sanitizedAnswers ? { answers: sanitizedAnswers } : {}),
        parentScope: currentScope,
      });
      if (currentKey !== key) deleteMirroredCard(key);
      return;
    }
    if (result === "parent_gone") {
      const removedCurrent = deleteMirroredCard(currentKey);
      if (currentKey !== key) {
        deleteMirroredCard(key);
        if (removedCurrent) {
          await showMirroredCard({
            kind: "resolved",
            parentSessionId: currentParentId,
            childSessionId: card.childSessionId,
            childItemId: card.childItemId,
            resolution: "cancelled",
          }, currentScope);
        }
      }
      throw new ChildCardNotWaitingError();
    }
    if (result === "pending") {
      if (currentKey !== key) pendingAnsweredMirroredCards.delete(key);
      if (activeMirroredCards.has(currentKey)) {
        pendingAnsweredMirroredCards.add(currentKey);
      }
      throw new Error(`That chat on ${where} has not confirmed your answer yet. This card closes when it does. If it stays open, answer again.`);
    }
    clearPending(currentKey);
    throw new Error(`${BRAND.NAME} couldn't give your answer to that chat on ${where}. Try again, or open the chat to answer there.`);
  };

  /** Deliver into a parent in one known scope, opening it when needed. */
  const deliverInScope = async (
    scope: ExternalChatScope,
    parentSessionId: string,
    wake: ExternalParentWakePayload,
    childProjectRoot?: string,
  ): Promise<ExternalWakeDeliveryResult> => {
    const tombGenBefore = deletedParentGen(parentSessionId.trim());
    let runtime: AdeRuntime | null = null;
    try {
      runtime = scope.kind === "personal"
        ? await deps.personalChatScope?.runtimeForDelivery() ?? null
        : scope.kind === "bots"
          ? await deps.botsScope?.runtimeForDelivery() ?? null
          : (await deps.scopeRegistry.get(scope.projectId)).runtime;
    } catch (error) {
      // The scope did not open (shutting down, refused as too slow): that says
      // nothing about the parent, so try again later.
      logger?.warn("cross_scope_chats.scope_open_failed", { scope, error: errorMessage(error) });
      return "failed";
    }
    if (!runtime?.agentChatService) return "failed";
    if (hasChat(runtime, parentSessionId)) {
      return await deliverToRuntimeAndHeal(runtime, parentSessionId, wake, tombGenBefore);
    }
    // Not in the pinned scope. The pin came from a path match against the
    // project registry, which can miss (a project re-registered under another
    // path); look in every open scope before calling the parent gone, or a
    // live parent would lose its child to an ancestor.
    const located = await locateChat(parentSessionId, { boot: false, hint: scope });
    if (!located?.runtime.agentChatService) {
      return forwardPastDeletedCopy(parentSessionId, wake, childProjectRoot) ?? "parent_gone";
    }
    return await deliverToRuntimeAndHeal(located.runtime, parentSessionId, wake, tombGenBefore);
  };

  const noteOnChild = async (entry: OutboxEntry, reason: ExternalWakeUndeliveredReason): Promise<void> => {
    try {
      const located = await locateChat(entry.wake.childSessionId, {
        boot: true,
        hint: scopeOfProjectRoot(entry.wake.childProjectRoot),
      });
      located?.runtime.agentChatService?.noteExternalParentUnreachable({
        childSessionId: entry.wake.childSessionId,
        parentSessionId: entry.wake.parentSessionId,
        parentMachineName: externalChatContext(entry.wake.parentSessionId)?.machineName ?? null,
        childTurnId: entry.wake.spawnCompletion.childTurnId ?? null,
        reason,
        // A same-scope parent that is gone: the child may report to the
        // nearest live chat above it instead, with this same report.
        ...(entry.target.kind === "local" && entry.target.scope ? { wake: entry.wake } : {}),
      });
    } catch (error) {
      logger?.warn("cross_scope_chats.child_notice_failed", { childSessionId: entry.wake.childSessionId, error: errorMessage(error) });
    }
  };

  /**
   * A report a moved chat's old copy passed on never got there: said on that
   * copy, with the report, since the child is often not here to tell (it ran
   * on another machine, or it was a scout's answer).
   */
  const noteOnForwardingCopy = async (entry: OutboxEntry, reason: ExternalWakeUndeliveredReason): Promise<void> => {
    const sessionId = entry.forwardedFrom;
    if (!sessionId) return;
    try {
      const located = await locateChat(sessionId, { boot: true, hint: scopeOfProjectRoot(entry.wake.childProjectRoot) });
      located?.runtime.agentChatService?.noteForwardUndelivered({
        sessionId,
        machineName: externalChatContext(entry.wake.parentSessionId)?.machineName ?? null,
        wake: entry.wake,
        reason,
      });
    } catch (error) {
      logger?.warn("cross_scope_chats.forward_notice_failed", { sessionId, error: errorMessage(error) });
    }
  };

  /**
   * The tokens a wake to another machine may carry, the move's forwarding one
   * first. A moved chat's own remote child here holds its own token too, which
   * the chat's machine accepts by the child's record even once the move's
   * grant there has aged out.
   */
  const wakeTokensOf = (entry: OutboxEntry): string[] => {
    const forwarded = forwardedParentWakeToken(entry.wake.parentSessionId) ?? entry.forwardToken ?? null;
    const own = childWakeToken(entry.wake.childSessionId);
    return [...new Set([forwarded, own].filter((token): token is string => Boolean(token)))];
  };

  const deliver = async (entry: OutboxEntry): Promise<ExternalWakeDeliveryResult> => {
    const { childProjectRoot: _root, parentSessionId: _parent, ...rest } = entry.wake;
    // When this outbox gives it up: a delivery that has to wait where it lands
    // (a CLI's turn boundary) stops then, never arriving after its notice.
    const wake = { ...rest, giveUpAt: entry.firstQueuedAt + GIVE_UP_AFTER_MS };
    if (wake.startupReport) {
      // It can wait long for a stopped Lead. If the child was taken over,
      // deleted, or worked again meanwhile, it wakes nobody and only closes the
      // card. A child's project that is not open cannot say yet, so it waits. A
      // report passed on for a moved parent can have its child on another machine.
      const childScope = scopeOfProjectRoot(entry.wake.childProjectRoot);
      const located = await locateChat(wake.childSessionId, { boot: false, hint: childScope });
      const childRuntime = located?.runtime ?? (entry.forwardedFrom ? null : await openRuntimeOf(childScope));
      if (!childRuntime?.agentChatService) {
        if (!entry.forwardedFrom) return "pending";
      } else if (!childRuntime.agentChatService.startupReportStands({
        childSessionId: wake.childSessionId,
        childTurnId: wake.spawnCompletion.childTurnId ?? "",
      })) {
        delete wake.startupReport;
      }
    }
    if (entry.target.kind === "local" && entry.target.scope) {
      return await deliverInScope(entry.target.scope, entry.wake.parentSessionId, wake, entry.wake.childProjectRoot);
    }
    if (entry.target.kind === "local") {
      return await deliverLocally(
        entry.wake.parentSessionId,
        wake,
        externalChatContext(entry.wake.parentSessionId)?.scope ?? null,
        entry.wake.childProjectRoot,
      );
    }
    // No bridge on this brain: it can never reach another machine.
    if (!deps.deliverRemote) return "failed";
    // No token yet: the create that brings it may not have returned here, while
    // the child's first turn already ended. Try again later.
    const tokens = wakeTokensOf(entry);
    if (!tokens.length) return "pending";
    let result: ExternalWakeDeliveryResult = "pending";
    let held = false;
    const fromMachineKey = deps.thisMachineKey?.() ?? null;
    for (const wakeToken of tokens) {
      result = await deps.deliverRemote(entry.target.machineKey, {
        parentChatSessionId: entry.target.parentChatSessionId,
        wakeToken,
        wake,
        ...(fromMachineKey ? { fromMachineKey } : {}),
      });
      // Refused or held under one token: the other may pass, by the child's
      // own record there or by the move's grant.
      if (result === "pending") held = true;
      else if (result !== "refused") return result;
    }
    // Held under one and refused under the other: still worth the retries.
    return held ? "pending" : result;
  };

  /** Entries a delivery is running for right now: never tried twice at once. */
  const inFlight = new Set<string>();

  const settle = async (entry: OutboxEntry, result: ExternalWakeDeliveryResult): Promise<void> => {
    if (result === "delivered") {
      forgetEntry(entry.key);
      logger?.info("cross_scope_chats.delivered", { key: entry.key, target: entry.target.kind, attempts: entry.attempts + 1 });
    } else if (now() - entry.firstQueuedAt < GIVE_UP_AFTER_MS) {
      const rebound = resolveReboundParent(
        entry.wake.parentSessionId,
        entry.wake.childSessionId,
        entry.target.kind === "local",
      );
      if (rebound) {
        const nextKey = spawnDeliveryKey(rebound.to, entry.wake.childSessionId, entry.wake.spawnCompletion.childTurnId);
        const duplicate = outbox.some((candidate) => candidate !== entry && candidate.key === nextKey);
        if (duplicate) {
          forgetEntry(entry.key);
          saveOutbox();
          logger?.info("cross_scope_chats.rebound_outbox_deduped", { from: entry.wake.parentSessionId, to: rebound.to, key: nextKey });
          return;
        }
        entry.wake = { ...entry.wake, parentSessionId: rebound.to };
        entry.key = nextKey;
        if (entry.target.kind === "local") {
          entry.target = rebound.toScope ? { kind: "local", scope: rebound.toScope } : { kind: "local" };
        }
        entry.attempts = 0;
        entry.nextAttemptAt = now();
        saveOutbox();
        void pump();
        return;
      }
      if (result === "failed" || result === "pending") {
        entry.attempts += 1;
        entry.nextAttemptAt = now() + Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** Math.max(0, entry.attempts - 1));
      } else {
        // Kept on disk until the child has handed the report on (a relink to a
        // live ancestor queues its replacement): a save meanwhile, or a restart,
        // must not lose it. Still in flight here, so the pump leaves it alone.
        const reason = result === "parent_gone" || result === "refused" ? result : "gave_up";
        await noteOnChild(entry, reason);
        await noteOnForwardingCopy(entry, reason);
        forgetEntry(entry.key);
        logger?.info("cross_scope_chats.dropped", { key: entry.key, reason: result });
      }
    } else {
      // Kept on disk until the child has handed the report on (a relink to a
      // live ancestor queues its replacement): a save meanwhile, or a restart,
      // must not lose it. Still in flight here, so the pump leaves it alone.
      const reason = result === "parent_gone" || result === "refused" ? result : "gave_up";
      await noteOnChild(entry, reason);
      await noteOnForwardingCopy(entry, reason);
      forgetEntry(entry.key);
      logger?.info("cross_scope_chats.dropped", { key: entry.key, reason: result });
    }
    saveOutbox();
  };

  const attempt = async (entry: OutboxEntry): Promise<ExternalWakeDeliveryResult> => {
    const flightKey = entry.key;
    inFlight.add(flightKey);
    try {
      let result: ExternalWakeDeliveryResult;
      try {
        result = await deliver(entry);
      } catch (error) {
        if (error instanceof MachineNotFoundError) {
          logger?.info("cross_scope_chats.target_machine_gone", {
            key: entry.key,
            machineKey: entry.target.kind === "remote" ? entry.target.machineKey : null,
          });
          result = "parent_gone";
        } else {
          logger?.warn("cross_scope_chats.delivery_error", { key: entry.key, error: errorMessage(error) });
          result = "failed";
        }
      }
      await settle(entry, result);
      return result;
    } finally {
      inFlight.delete(flightKey);
    }
  };

  /**
   * One parent's reports go in order, on a lane of their own, so a parent that
   * is slow to take one holds up nobody else's.
   */
  const laneKeyOf = (entry: OutboxEntry): string => (entry.target.kind === "remote"
    ? `machine:${entry.target.machineKey}\0${entry.target.parentChatSessionId}`
    : `local\0${entry.wake.parentSessionId}`);

  /** The pass running for each lane, with the machine it delivers to (null: this one). */
  const pumping = new Map<string, { machineKey: string | null; pass: Promise<void> }>();
  /** Machines a delivery failed to reach, until every lane to them has ended. */
  const darkMachines = new Set<string>();

  /**
   * One lane's due entries, oldest first, until none is left that this pass
   * has not tried: a report queued while a delivery ran goes right after it.
   * One dark machine must not hold up everything queued behind it: after the
   * first failure, the other entries for it wait for the next pass, on every
   * lane to it.
   */
  const pumpLane = async (laneKey: string): Promise<void> => {
    const tried = new Set<string>();
    for (;;) {
      const entry = outbox.find((candidate) => candidate.nextAttemptAt <= now()
        && !tried.has(candidate.key)
        // Being tried right now (a fresh local report).
        && !inFlight.has(candidate.key)
        // The account's queue delivers it.
        && candidate.handedOffAt == null
        && laneKeyOf(candidate) === laneKey);
      if (!entry) return;
      tried.add(entry.key);
      // Past the give-up age the report is given up, never delivered: an
      // outbox taken over from a brain silent that long (a stopped dev brain)
      // would otherwise post day-old reports, often about chats deleted since,
      // into the parent as if they had just finished. No delivery was tried,
      // so its machine is not marked dark for the reports behind it.
      if (now() - entry.firstQueuedAt >= GIVE_UP_AFTER_MS) {
        const flightKey = entry.key;
        inFlight.add(flightKey);
        try {
          await settle(entry, "failed");
        } finally {
          inFlight.delete(flightKey);
        }
        continue;
      }
      const machineKey = entry.target.kind === "remote" ? entry.target.machineKey : null;
      if (machineKey && darkMachines.has(machineKey)) {
        await settle(entry, "failed");
        continue;
      }
      const result = await attempt(entry);
      if (!machineKey) continue;
      // Only a transport failure says the machine is dark; "pending" is one
      // child waiting on its own handshake.
      if (result === "failed") darkMachines.add(machineKey);
      else darkMachines.delete(machineKey);
    }
  };

  /** Until when a wake the account's queue holds is still asked about. */
  const askHandoffUntil = (entry: OutboxEntry): number => entry.firstQueuedAt + CLOUD_QUEUE_ASK_WINDOW_MS;
  /**
   * Wakes the account's queue held past their last ask: none was answered in time,
   * so nothing more will be learned of them here. Dropped without a notice,
   * since the queue may well have delivered them.
   */
  const forgetUnansweredHandoffs = (): void => {
    const stale = outbox.filter((entry) => entry.handedOffAt != null && !inFlight.has(entry.key) && now() >= askHandoffUntil(entry));
    if (!stale.length) return;
    for (const entry of stale) {
      forgetEntry(entry.key);
      logger?.info("cross_scope_chats.cloud_queue_handoff_unanswered", { key: entry.key });
    }
    saveOutbox();
  };

  /**
   * The lanes go side by side: a delivery that waits minutes (a sleeping DAEX
   * Cloud Mac starting, a busy parent) holds up only that parent's reports.
   * Resolves once every pass running now has ended.
   */
  const pump = (): Promise<void> => {
    forgetUnansweredHandoffs();
    if (remoteTerminalWatchesDirty) saveRemoteTerminalWatchGrants();
    rescanOrphanedRemoteTerminalWatchFinalOutboxes();
    for (const entry of outbox) {
      if (entry.handedOffAt != null || entry.nextAttemptAt > now()) continue;
      const laneKey = laneKeyOf(entry);
      if (pumping.has(laneKey)) continue;
      const machineKey = entry.target.kind === "remote" ? entry.target.machineKey : null;
      const pass = pumpLane(laneKey).finally(() => {
        pumping.delete(laneKey);
        if (machineKey && ![...pumping.values()].some((lane) => lane.machineKey === machineKey)) darkMachines.delete(machineKey);
      });
      pumping.set(laneKey, { machineKey, pass });
    }
    return Promise.allSettled([
      ...[...pumping.values()].map((lane) => lane.pass),
      ...(remoteTerminalWatchFinalOutbox.length ? [pumpRemoteTerminalWatchFinalOutbox()] : []),
    ]).then(() => undefined);
  };

  const withBootedParentRuntime = (
    parentSessionId: string,
    warnEvent: string,
    warnMeta: Record<string, unknown>,
    fn: (runtime: AdeRuntime) => void,
    whenClosed?: () => void,
  ): void => {
    const context = externalChatContext(parentSessionId);
    const scope = context?.scope ?? null;
    if (!scope || parseForeignCallerSessionId(parentSessionId)) return;
    let runtimePromise: Promise<AdeRuntime | null> | null = null;
    if (scope.kind === "bots") {
      runtimePromise = deps.botsScope?.peekRuntime() ?? null;
    } else if (scope.kind === "project") {
      runtimePromise = deps.scopeRegistry.getIfBooted(scope.projectId)?.then((found) => found.runtime) ?? null;
    }
    if (!runtimePromise) {
      whenClosed?.();
      return;
    }
    void runtimePromise
      .then((runtime) => {
        if (runtime) fn(runtime);
        else whenClosed?.();
      })
      .catch((error: unknown) => {
        deps.logger?.warn(warnEvent, {
          parentSessionId,
          ...warnMeta,
          error: errorMessage(error),
        });
      });
  };

  const isProvisioningCloudSubagent = (entry: RemoteChildRecord): boolean =>
    entry.cloud === true && !entry.peer && (!entry.machineKey || entry.provisioning === true);

  /**
   * Cancels a still-provisioning DAEX Cloud lane launch whose parent chat was
   * deleted before its child chat started, and clears its durable `working`
   * state only once cancellation is confirmed.
   */
  const cancelProvisioningCloudSubagent = async (child: RemoteChildRecord): Promise<boolean> => {
    if (!child.cloud || child.peer) return false;
    if (!deps.cancelCloudLaunch) {
      logger?.warn("cross_scope_chats.cloud_launch_cancel_skipped", {
        launchId: child.childSessionId,
        parentChatSessionId: child.parentChatSessionId,
        reason: "cancel_unavailable",
      });
      return false;
    }
    const result = await deps.cancelCloudLaunch({
      launchId: child.childSessionId,
      parentChatSessionId: child.formerParents?.[0] ?? child.parentChatSessionId,
    });
    if (result == null) {
      logger?.warn("cross_scope_chats.cloud_launch_cancel_skipped", {
        launchId: child.childSessionId,
        parentChatSessionId: child.parentChatSessionId,
        reason: "launch_not_found",
      });
      return false;
    }
    noteRemoteChildWorking(child.childSessionId, false);
    markRemoteChildStarted(child.childSessionId);
    logger?.info("cross_scope_chats.cloud_launch_cancelled", {
      launchId: child.childSessionId,
      parentChatSessionId: child.parentChatSessionId,
    });
    return true;
  };

  const deleteStartedRemoteChild = async (
    latestChild: { childSessionId: string; parentChatSessionId: string; formerParents?: readonly string[] },
    activeMachineKey: string,
  ): Promise<"deleted" | "kept" | "not_found"> => {
    const callRemote = deps.callRemote;
    if (!callRemote) return "not_found";
    const sessionId = latestChild.childSessionId;
    const located = await callRemote({
      machineKey: activeMachineKey,
      scope: { kind: "machine" },
      method: "chats.locate",
      params: { sessionId },
      callerChatSessionId: latestChild.parentChatSessionId,
    });
    const scope = isRecord(located) && isRecord(located.scope) ? located.scope : null;
    if (scope?.kind !== "project" || typeof scope.projectId !== "string") return "not_found";
    const selector = scope.projectId;
    const act = async (action: string, extra: Record<string, string> = {}) => remoteActionResult(await callRemote({
      machineKey: activeMachineKey,
      scope: { kind: "project", selector },
      method: "ade/actions/call",
      params: { name: "run_ade_action", arguments: { domain: "chat", action, args: { sessionId, ...extra } } },
      callerChatSessionId: latestChild.parentChatSessionId,
    }));
    const summary = await act("getSessionSummary");
    const parent = typeof summary?.orchestrationParentSessionId === "string" ? summary.orchestrationParentSessionId : null;
    const namedParentId = parent ? parseForeignCallerSessionId(parent)?.chatSessionId : null;
    if (!parent || !namedParentId || summary?.spawnKind !== "subagent" || !reportsTo(latestChild, namedParentId)) return "kept";
    // Checked there again with the delete: it may be taken over in between.
    await act("deleteSession", { onlyIfSubagentOf: parent });
    noteRemoteChildWorking(sessionId, false);
    markRemoteChildStarted(sessionId);
    logger?.info("cross_scope_chats.remote_subagent_deleted", {
      machineKey: activeMachineKey,
      childSessionId: sessionId,
      parentChatSessionId: latestChild.parentChatSessionId,
    });
    return "deleted";
  };

  /**
   * Re-reads the latest record from disk (which may have bound its `machineKey`
   * after restart/eviction or mid-cancel) and deletes the started subagent on
   * that computer so it never leaks.
   */
  const deleteStartedAfterCancelFallback = async (
    child: RemoteChildRecord,
    fallbackMachineKey: string | null,
    options?: { swallowRetryError?: boolean; skipMachineKey?: string | null },
  ): Promise<boolean> => {
    if (!deps.callRemote) return false;
    mergeChildrenFromDisk();
    const latest = remoteChild(child.childSessionId) ?? child;
    const retryMachineKey = latest.machineKey ?? fallbackMachineKey;
    if (!retryMachineKey || retryMachineKey === options?.skipMachineKey) return false;
    try {
      const retried = await deleteStartedRemoteChild(latest, retryMachineKey);
      return retried === "deleted" || retried === "kept";
    } catch (retryError) {
      if (!options?.swallowRetryError) throw retryError;
      logger?.warn("cross_scope_chats.remote_subagent_delete_retry_failed", {
        stage: "remote_delete_retry",
        launchId: child.childSessionId,
        parentChatSessionId: child.parentChatSessionId,
        error: errorMessage(retryError),
      });
      return false;
    }
  };

  /**
   * Cancels a still-provisioning Cloud subagent launch; if the launch record is
   * gone (`false`) or cancel throws after the agent started, falls through to
   * re-reading from disk and deleting the started remote subagent.
   */
  const cancelProvisioningOrDeleteStarted = async (
    child: RemoteChildRecord,
    fallbackMachineKey: string | null,
    options?: { swallowCancelError?: boolean; skipMachineKey?: string | null },
  ): Promise<boolean> => {
    const skipMachineKey = options?.skipMachineKey ?? null;
    try {
      if (await cancelProvisioningCloudSubagent(child)) return true;
    } catch (cancelError) {
      if (await deleteStartedAfterCancelFallback(child, fallbackMachineKey, { swallowRetryError: true, skipMachineKey })) return true;
      if (options?.swallowCancelError) {
        if (!isCloudLaunchAlreadyStartedError(cancelError)) {
          logger?.warn("cross_scope_chats.cloud_launch_cancel_failed", {
            stage: "cloud_launch_cancel",
            launchId: child.childSessionId,
            parentChatSessionId: child.parentChatSessionId,
            error: errorMessage(cancelError),
          });
        }
        return false;
      }
      throw cancelError;
    }
    return await deleteStartedAfterCancelFallback(child, fallbackMachineKey, {
      swallowRetryError: options?.swallowCancelError === true,
      skipMachineKey,
    });
  };

  /**
   * Deletes a remote subagent that finished spawning after its local parent was
   * deleted (so it was never persisted in `remote-children.json`).
   */
  const deleteOrphanedRemoteSubagent = async (input: {
    parentChatSessionId: string;
    childSessionId: string;
    machineKey: string;
  }): Promise<"deleted" | "kept" | "not_found" | "no_transport"> => {
    if (!deps.callRemote) {
      logger?.warn("cross_scope_chats.orphan_subagent_not_deleted", {
        childSessionId: input.childSessionId,
        parentChatSessionId: input.parentChatSessionId,
        machineKey: input.machineKey,
        outcome: "no_transport",
      });
      return "no_transport";
    }
    const outcome = await deleteStartedRemoteChild(
      { childSessionId: input.childSessionId, parentChatSessionId: input.parentChatSessionId },
      input.machineKey,
    );
    if (outcome !== "deleted" && outcome !== "kept") {
      logger?.warn("cross_scope_chats.orphan_subagent_not_deleted", {
        childSessionId: input.childSessionId,
        parentChatSessionId: input.parentChatSessionId,
        machineKey: input.machineKey,
        outcome,
      });
    }
    return outcome;
  };

  /**
   * Deletes a subagent on another machine whose parent here was deleted. That
   * machine's own record decides: a chat since made a peer, taken over or
   * given another parent stays. Its brain takes the subagents below it along.
   * For a DAEX Cloud subagent that is still provisioning (no `machineKey` yet,
   * or `provisioning: true` while cloning/setting up), cancels the in-flight
   * Cloud launch first before calling the remote machine.
   */
  const deleteRemoteSubagent = async (child: RemoteChildRecord): Promise<void> => {
    const callRemote = deps.callRemote;
    const { machineKey } = child;
    if (!machineKey || isProvisioningCloudSubagent(child)) {
      if (!child.cloud || child.peer) return;
      await cancelProvisioningOrDeleteStarted(child, machineKey);
      return;
    }
    if (!callRemote) {
      if (child.cloud && !child.peer) {
        await cancelProvisioningCloudSubagent(child);
      }
      return;
    }
    let outcome: "deleted" | "kept" | "not_found";
    try {
      outcome = await deleteStartedRemoteChild(child, machineKey);
    } catch (error) {
      if (child.cloud && !child.peer && deps.cancelCloudLaunch) {
        if (await cancelProvisioningOrDeleteStarted(child, machineKey, { swallowCancelError: true })) return;
      }
      throw error;
    }
    if (outcome !== "not_found") return;
    if (child.cloud && !child.peer && deps.cancelCloudLaunch) {
      await cancelProvisioningOrDeleteStarted(child, machineKey, { skipMachineKey: machineKey });
    }
  };

  /** Queue a report to a chat on this machine, in `scope`. False when it is not on disk. `onSaved` runs once it is, before its delivery starts. */
  const queueLocalReport = (wake: ExternalParentWake, scope: ExternalChatScope | null, onSaved?: () => void): boolean => {
    const key = spawnDeliveryKey(wake.parentSessionId, wake.childSessionId, wake.spawnCompletion.childTurnId);
    if (outbox.some((entry) => entry.key === key)) {
      onSaved?.();
      return true;
    }
    // Full: delivered directly by the caller, never by dropping an accepted report.
    if (outbox.length >= MAX_OUTBOX) {
      logger?.warn("cross_scope_chats.outbox_full", { key });
      return false;
    }
    const entry: OutboxEntry = {
      key,
      wake,
      target: scope ? { kind: "local", scope } : { kind: "local" },
      attempts: 0,
      firstQueuedAt: now(),
      nextAttemptAt: now(),
      durable: true,
    };
    const before = outbox;
    outbox = [...outbox, entry];
    if (!saveOutbox()) {
      // Not on disk, so not durable: hand it back and let the caller
      // deliver it directly, as it does with no router.
      outbox = before;
      return false;
    }
    onSaved?.();
    // Saved first, then tried at once on its own: a report to a chat here
    // must not wait in the pump behind another machine's slow delivery.
    void attempt(entry);
    return true;
  };

  /**
   * A report this brain makes itself for a child it started elsewhere: a DAEX
   * Cloud launch that ended before there was a chat to report. False when no
   * chat here started it, or the report could not be saved: then the child
   * still owes it (`working`), and the next check tries again.
   */
  const reportForRemoteChild = (wake: ExternalParentWakePayload): boolean => {
    if (!remoteChild(wake.childSessionId)) mergeChildrenFromDisk();
    const child = remoteChild(wake.childSessionId);
    if (!child) return false;
    return queueLocalReport(
      { ...wake, parentSessionId: child.parentChatSessionId, childProjectRoot: "" },
      child.parentScope,
      () => { if (!wake.notice) noteRemoteChildWorking(child.childSessionId, false); },
    );
  };

  const parentSetOf = (parentSessionIds: readonly string[]): Set<string> =>
    new Set(parentSessionIds.map((id) => id.trim()).filter(Boolean));

  const pruneActiveMirroredCards = (parents: ReadonlySet<string>): void => {
    for (const [key, card] of [...activeMirroredCards]) {
      if (parents.has(card.parentSessionId)) deleteMirroredCard(key);
    }
  };

  const prunePartsForParents = (parents: ReadonlySet<string>): void => {
    deps.onDeleteParents?.([...parents]);
    recordDeletedParents(parents);
    pruneActiveMirroredCards(parents);
    // Another brain on this home may have recorded a child since this one read the file.
    mergeChildrenFromDisk();
  };

  const router: ExternalParentRouter = {
    deleteSubagentsElsewhere(parentSessionIds) {
      const parents = parentSetOf(parentSessionIds);
      if (!parents.size) return;
      recordCascadeDeletedParents(parents);
      prunePartsForParents(parents);
      const remote = remoteChildren.filter((entry) => parents.has(entry.parentChatSessionId));
      const warn = (step: string) => (error: unknown): void => {
        logger?.warn("cross_scope_chats.subagent_delete_failed", { step, parentSessionIds: [...parents], error: errorMessage(error) });
      };
      void openRuntimes()
        .then((runtimes) => Promise.all(runtimes.map((runtime) =>
          runtime.agentChatService?.deleteSubagentsOfDeletedParents([...parents]).catch(warn("other_project")))))
        .catch(warn("other_project"));
      for (const child of remote) {
        const step = isProvisioningCloudSubagent(child) ? "cloud_launch" : "other_machine";
        void deleteRemoteSubagent(child).catch(warn(step));
      }
    },
    cancelProvisioningForDeletedParents(parentSessionIds) {
      const parents = parentSetOf(parentSessionIds);
      if (!parents.size) return;
      prunePartsForParents(parents);
      const provisioning = remoteChildren.filter(
        (entry) => parents.has(entry.parentChatSessionId) && isProvisioningCloudSubagent(entry),
      );
      const warn = (error: unknown): void => {
        logger?.warn("cross_scope_chats.subagent_delete_failed", {
          step: "cloud_launch",
          parentSessionIds: [...parents],
          error: errorMessage(error),
        });
      };
      for (const child of provisioning) {
        void cancelProvisioningOrDeleteStarted(child, child.machineKey).catch(warn);
      }
    },
    pruneMirroredCardsForDeletedParents(parentSessionIds) {
      const parents = parentSetOf(parentSessionIds);
      if (!parents.size) return;
      recordDeletedParents(parents);
      pruneActiveMirroredCards(parents);
    },
    clearDeletedParent,
    async localLineageOfRemoteChild(foreignSessionId) {
      const childSessionId = parseForeignCallerSessionId(foreignSessionId)?.chatSessionId;
      const machineKey = externalChatContext(foreignSessionId)?.machineKey;
      if (!childSessionId || !machineKey) return null;
      const startedBy = remoteChildren
        .find((entry) => entry.childSessionId === childSessionId && entry.machineKey === machineKey)?.parentChatSessionId;
      return startedBy ? { startedBy, parentSessionIdFor: parentSessionLookup(await openRuntimes()) } : null;
    },
    route(wake, options) {
      const durable = options?.durable === true;
      const key = spawnDeliveryKey(wake.parentSessionId, wake.childSessionId, wake.spawnCompletion.childTurnId);
      // Already queued. A durable caller hears true only once it is on disk:
      // an earlier save of it may have failed.
      if (outbox.some((entry) => entry.key === key)) return durable ? saveOutbox() : true;
      const context = externalChatContext(wake.parentSessionId);
      // Only a parent the brain recorded is routed. Any other parent missing
      // from the reporting service was deleted, or never was a chat.
      if (!context) return false;
      const foreign = parseForeignCallerSessionId(wake.parentSessionId);
      let target: OutboxTarget;
      if (foreign) {
        if (!context.machineKey || !foreign.chatSessionId || !deps.deliverRemote) return false;
        target = { kind: "remote", machineKey: context.machineKey, parentChatSessionId: foreign.chatSessionId };
      } else {
        target = { kind: "local" };
      }
      // Full: a durable report is handed back rather than make room by
      // dropping a report this outbox already accepted; any report is when
      // every entry is one whose caller let go of its own copy.
      if (outbox.length >= MAX_OUTBOX && (durable || outbox.every((entry) => entry.durable))) {
        logger?.warn("cross_scope_chats.outbox_full", { key });
        return false;
      }
      const forwardedFrom = options?.forwardedFrom?.trim();
      const forwardToken = foreign ? forwardedParentWakeToken(wake.parentSessionId) : null;
      const before = outbox;
      outbox = [...outbox, {
        key,
        wake,
        target,
        attempts: 0,
        firstQueuedAt: now(),
        nextAttemptAt: now(),
        ...(forwardedFrom ? { forwardedFrom } : {}),
        ...(forwardToken ? { forwardToken } : {}),
        ...(durable ? { durable: true as const } : {}),
      }];
      trimOutbox();
      if (!saveOutbox() && durable) {
        // Not on disk: handed back, so the caller's own durable copy (a
        // forwarding chat's queued report) stays and is tried again. The
        // outbox is exactly as it was.
        outbox = before;
        return false;
      }
      void pump();
      return true;
    },
    queueLocal: (wake) => queueLocalReport(wake, scopeOfProjectRoot(wake.childProjectRoot)),
    recordMovedParentGrant,
    countActiveRemoteChildren,
    mirrorChildPendingInput(event: ExternalChildPendingInputEvent) {
      const foreign = parseForeignCallerSessionId(event.parentSessionId);
      if (foreign) {
        const machineKey = externalChatContext(event.parentSessionId)?.machineKey;
        if (machineKey && foreign.chatSessionId) cardSender?.push(event, { machineKey, parentChatSessionId: foreign.chatSessionId });
        return;
      }
      const trimmedParentId = event.parentSessionId.trim();
      const cardKey = mirroredCardKey(event.parentSessionId, event.childSessionId, event.childItemId);
      const tombGen = event.kind === "open" ? deletedParentGen(trimmedParentId) : undefined;
      if (event.kind === "open" && tombGen !== undefined) {
        const token = Symbol();
        pendingTombstonedOpens.set(cardKey, token);
        void locateChat(trimmedParentId, { boot: false, hint: externalChatContext(event.parentSessionId)?.scope ?? null })
          .then((liveParent) => {
            if (pendingTombstonedOpens.get(cardKey) !== token || isTombstoneSuperseded(trimmedParentId, tombGen)) return;
            if (!liveParent?.runtime.agentChatService) return;
            clearDeletedParent(trimmedParentId, tombGen);
            const at = now();
            const existing = activeMirroredCards.get(cardKey);
            activeMirroredCards.set(cardKey, {
              ...event,
              openedAt: existing?.openedAt ?? at,
              lastSeenAt: at,
              ...(existing?.shownRuntime ? { shownRuntime: existing.shownRuntime } : {}),
            });
            const accepted: boolean | void = liveParent.runtime.agentChatService.receiveExternalChildPendingInput?.(event);
            const active = activeMirroredCards.get(cardKey);
            if (accepted !== false && active) active.shownRuntime = new WeakRef(liveParent.runtime);
            else if (active) delete active.shownRuntime;
          })
          .catch((error: unknown) => {
            deps.logger?.warn("cross_scope_chats.mirror_child_card_failed", {
              parentSessionId: event.parentSessionId,
              childSessionId: event.childSessionId,
              kind: event.kind,
              error: errorMessage(error),
            });
          })
          .finally(() => {
            if (pendingTombstonedOpens.get(cardKey) === token) pendingTombstonedOpens.delete(cardKey);
          });
        return;
      }
      pendingTombstonedOpens.delete(cardKey);
      if (event.kind === "open") {
        const at = now();
        const existing = activeMirroredCards.get(cardKey);
        activeMirroredCards.set(cardKey, {
          ...event,
          openedAt: existing?.openedAt ?? at,
          lastSeenAt: at,
          ...(existing?.shownRuntime ? { shownRuntime: existing.shownRuntime } : {}),
        });
      } else {
        deleteMirroredCard(cardKey);
      }
      // A Cloud login can start on this machine before the remote CLI has
      // any external chat context. The committed parent grant knows its scope.
      const linked = remoteChild(event.childSessionId);
      if (linked?.cloud && linked.parentChatSessionId === trimmedParentId && event.childItemId === "cli-cloud-sign-in") {
        void showMirroredCard(event, linked.parentScope);
        return;
      }
      withBootedParentRuntime(event.parentSessionId, "cross_scope_chats.mirror_child_card_failed", {
        childSessionId: event.childSessionId,
        kind: event.kind,
      }, (runtime) => {
        if (event.kind === "open" && !activeMirroredCards.has(cardKey)) return;
        const accepted: boolean | void = runtime.agentChatService?.receiveExternalChildPendingInput?.(event);
        if (event.kind === "open") {
          const active = activeMirroredCards.get(cardKey);
          if (accepted !== false && active) active.shownRuntime = new WeakRef(runtime);
          else if (active) delete active.shownRuntime;
        }
      }, () => closePassedOnCard(event));
    },
    collectExternalChildPendingInputs(parentSessionId: string) {
      const trimmed = parentSessionId.trim();
      if (!trimmed) return [];
      const out: Array<{
        parentSessionId: string;
        childSessionId: string;
        childProjectRoot: string;
        childItemId: string;
        request: Extract<ExternalChildPendingInputEvent, { kind: "open" }>["request"];
        fromPeer?: boolean;
      }> = [];
      for (const entry of activeMirroredCards.values()) {
        if (entry.parentSessionId !== trimmed) continue;
        out.push({
          parentSessionId: entry.parentSessionId,
          childSessionId: entry.childSessionId,
          childProjectRoot: entry.childProjectRoot,
          childItemId: entry.childItemId,
          request: entry.request,
          ...(entry.fromPeer ? { fromPeer: true } : {}),
        });
      }
      return out;
    },
    externalChildCardParentIds: () => [...new Set([...activeMirroredCards.values()].map((card) => card.parentSessionId.trim()))],
    noteExternalChildSpawned(args) {
      withBootedParentRuntime(args.parentSessionId, "cross_scope_chats.note_external_child_spawned_failed", {
        childSessionId: args.childSessionId,
      }, (runtime) => {
        runtime.agentChatService?.noteBotAskChildSpawned?.(args.parentSessionId, args.childSessionId);
      });
    },
    noteExternalChildSettled(args) {
      withBootedParentRuntime(args.parentSessionId, "cross_scope_chats.note_external_child_settled_failed", {
        childSessionId: args.childSessionId,
      }, (runtime) => {
        runtime.agentChatService?.noteBotAskChildSettled?.(args.parentSessionId, args.childSessionId);
      });
    },
    async respondToExternalChildPendingInput(args) {
      const remote = [...activeMirroredCards].find(([, entry]) => entry.childMachineKey
        && entry.childSessionId === args.childSessionId && entry.childItemId === args.childItemId);
      if (remote) {
        if (args.unattributed) throw new Error("Only the person can answer this request.");
        const [key, card] = remote;
        return await answerRemoteCard(key, card as ActiveMirroredCard & { childMachineKey: string }, args.response);
      }
      const rootHint = args.childProjectRoot.trim() ? registeredScopeOfProjectRoot(args.childProjectRoot) : null;
      const located = await locateChatBootingIfFound(args.childSessionId, rootHint);
      if (located === undefined) {
        throw new Error(`${BRAND.NAME} couldn't reach that chat's project right now. Try again, or open the chat to answer there.`);
      }
      const dropLocalMirroredCards = (): ActiveMirroredCard[] => {
        const dropped: ActiveMirroredCard[] = [];
        for (const [key, entry] of [...activeMirroredCards]) {
          if (entry.childMachineKey || entry.childSessionId !== args.childSessionId || entry.childItemId !== args.childItemId) continue;
          deleteMirroredCard(key);
          dropped.push(entry);
        }
        return dropped;
      };
      if (!located?.runtime.agentChatService) {
        dropLocalMirroredCards();
        throw new ChildCardNotWaitingError();
      }
      if (args.unattributed && located.runtime.agentChatService.isUserOnlyPendingInput?.({
        sessionId: args.childSessionId,
        itemId: args.childItemId,
      })) {
        throw new Error("Only the person can answer this request.");
      }
      let result: { implementationSessionId: string } | void;
      try {
        result = await located.runtime.agentChatService.respondToInput({
          ...args.response,
          sessionId: args.childSessionId,
          itemId: args.childItemId,
          ...(args.unattributed ? { unattributed: true } : {}),
        });
      } catch (error) {
        if (isChildCardNotWaitingError(error)) dropLocalMirroredCards();
        throw error;
      }
      // Deterministically close any matching local mirrored card that the child
      // did not already resolve (e.g. after the child's project runtime reloaded
      // and lost its in-memory mirror tracking).
      const remaining = dropLocalMirroredCards();
      if (remaining.length) {
        const resolution = resolutionForResponse(args.response);
        await Promise.all(remaining.map((entry) => {
          const sanitizedAnswers = resolution === "accepted"
            ? sanitizeAnswersForTranscript(entry.request.questions ?? [], args.response.answers)
            : undefined;
          return showMirroredCard({
            kind: "resolved",
            parentSessionId: entry.parentSessionId,
            childSessionId: entry.childSessionId,
            childItemId: entry.childItemId,
            resolution,
            ...(sanitizedAnswers ? { answers: sanitizedAnswers } : {}),
          }, externalChatContext(entry.parentSessionId)?.scope ?? null);
        }));
      }
      return result;
    },
    deliverRemoteTerminalWatchWake,
    enqueueRemoteTerminalWatchFinalWake,
    listRemoteTerminalWatches,
    countActiveRemoteTerminalWatches,
    unwatchRemoteTerminalWatches,
    retireRemoteTerminalWatchesForChat,
  };

  /**
   * The one token a wake handed to the account's queue carries, with no
   * second try once the queue has it. A report passed on to a moved chat (by
   * the copy it left, or past that copy deleted: both queue it with
   * `forwardedFrom`) carries the move's forwarding token: the child's own was
   * issued for its first parent, often by another machine, and the chat's
   * machine now does not know it. Any other carries the child's own when it
   * has one, even with a forwarding token remembered for its parent (a moved
   * chat's own remote child here): the parent's machine knows the child by it
   * (held, never refused, while its record there is missing), even once a
   * move's grant there has aged out.
   */
  const cloudQueueTokenOf = (entry: OutboxEntry): string | undefined => {
    const [first] = wakeTokensOf(entry);
    return entry.forwardedFrom ? first : childWakeToken(entry.wake.childSessionId) ?? first;
  };

  /**
   * Send one wake to the account's queue and apply its answer. The same
   * message id every time, so asking about one the queue already holds stores
   * nothing new. Delivered (or taken with no more said), it goes; held, it
   * stays as the queue's (`handedOffAt`), never tried or given up here; never
   * delivered, its child and the copy that passed it on are told. Null when it
   * was not sent: gone or in flight meanwhile, or no token for it yet.
   */
  const sendToCloudQueue = async (entry: RemoteOutboxEntry, enqueue: CloudQueueEnqueue): Promise<CloudQueueWakeHandoffResult | null> => {
    if (inFlight.has(entry.key) || !outbox.some((candidate) => candidate.key === entry.key)) return null;
    const token = cloudQueueTokenOf(entry);
    if (!token) return null;
    const { childProjectRoot: _root, parentSessionId: _parent, ...wake } = entry.wake;
    const logMeta = { key: entry.key, machineKey: entry.target.machineKey };
    inFlight.add(entry.key);
    try {
      let outcome: CloudQueueWakeHandoffResult;
      try {
        // Cut short, it is left to finish on its own; its answer is learned
        // by asking again with the same message id.
        outcome = await answerWithin<CloudQueueWakeHandoffResult>(enqueue({
          machineKey: entry.target.machineKey,
          parentChatSessionId: entry.target.parentChatSessionId,
          messageId: `wake_${createHash("sha256").update(entry.key).digest("hex").slice(0, 40)}`,
          payload: {
            parentChatSessionId: entry.target.parentChatSessionId,
            wakeToken: token,
            // The receiver gives it up when this outbox would have.
            wake: { ...wake, giveUpAt: entry.firstQueuedAt + GIVE_UP_AFTER_MS },
          },
        }), CLOUD_QUEUE_REQUEST_MAX_MS, () => {
          logger?.warn("cross_scope_chats.cloud_queue_request_cut_short", logMeta);
          return "failed";
        });
      } catch (error) {
        logger?.warn("cross_scope_chats.cloud_queue_handoff_failed", { ...logMeta, error: errorMessage(error) });
        outcome = "failed";
      }
      if (typeof outcome === "object") {
        // The queue settled it and it never arrived: said where a failed
        // delivery from here would say it.
        await noteOnChild(entry, outcome.undelivered);
        await noteOnForwardingCopy(entry, outcome.undelivered);
        forgetEntry(entry.key);
        saveOutbox();
        logger?.info("cross_scope_chats.cloud_queue_undelivered", { ...logMeta, reason: outcome.undelivered });
      } else if (outcome === "delivered" || outcome === "queued") {
        forgetEntry(entry.key);
        saveOutbox();
      } else if (outcome === "held" && entry.handedOffAt == null) {
        entry.handedOffAt = now();
        saveOutbox();
      }
      return outcome;
    } finally {
      inFlight.delete(entry.key);
    }
  };

  /** Wakes the account's queue holds that are still worth asking about (`askHandoffUntil`). */
  const handedOffToAsk = (): RemoteOutboxEntry[] => outbox.filter((entry): entry is RemoteOutboxEntry =>
    entry.target.kind === "remote" && entry.handedOffAt != null && !inFlight.has(entry.key) && now() < askHandoffUntil(entry));

  /**
   * When each held wake was last asked about (a running count, in memory): a
   * pass asks the longest-unasked first, so a pass whose budget runs out
   * partway leaves the next pass to start where it stopped.
   */
  const lastAsked = new Map<string, number>();
  let askCount = 0;

  const askAbout = async (entries: readonly RemoteOutboxEntry[], enqueue: CloudQueueEnqueue, stillGoing: () => boolean): Promise<void> => {
    const inOutbox = new Set(outbox.map((entry) => entry.key));
    for (const key of lastAsked.keys()) if (!inOutbox.has(key)) lastAsked.delete(key);
    const ordered = [...entries].sort((left, right) => (lastAsked.get(left.key) ?? 0) - (lastAsked.get(right.key) ?? 0));
    for (const entry of ordered) {
      if (!stillGoing()) return;
      lastAsked.set(entry.key, ++askCount);
      const outcome = await sendToCloudQueue(entry, enqueue);
      if (outcome === "delivered" || outcome === "queued") {
        logger?.info("cross_scope_chats.cloud_queue_delivered", { key: entry.key, machineKey: entry.target.machineKey });
      }
    }
  };

  /**
   * Ask the account what became of the wakes its queue holds, and hand none
   * off. Each rest asks (`handoffRemoteToCloudQueue`); an awake computer asks
   * too, at start and then hourly, or one that woke and stayed up past its
   * last rest's ask would forget them unanswered and never note a report that
   * failed. Sends nothing when none is held, so a computer whose account
   * server never answered "held" (an older one) is never asked.
   */
  const askAboutHandedOffWakes = async (
    enqueue: CloudQueueEnqueue,
    options?: { shouldContinue?: () => boolean },
  ): Promise<void> => {
    await askAbout(handedOffToAsk(), enqueue, () => !options?.shouldContinue || options.shouldContinue());
  };

  /**
   * Before a DAEX Cloud computer rests (`saveForRest`), hand undelivered
   * waking remote outbox entries to the account's message queue so they wake
   * and arrive on their target cloud computer without this computer staying
   * awake or dropping them after 24 h asleep. Entries for non-cloud targets
   * (`not_cloud`) or transient failures stay in the local outbox, and
   * the computer retries them the next time it is awake, until they are given
   * up (`GIVE_UP_AFTER_MS`).
   * Quiet peer notices (`spawnKind === "peer"` or `routeQuietly`) never wake
   * a sleeping computer through the account queue.
   *
   * One the queue holds stays here, never tried or given up here; each later
   * rest asks the account about it again (the same message id, so nothing new
   * is queued), until a week after it was first queued
   * (`CLOUD_QUEUE_ASK_WINDOW_MS`). Delivered, it goes; never delivered, its
   * child and the copy that passed it on are told.
   */
  const handoffRemoteToCloudQueue = async (
    enqueue: CloudQueueEnqueue,
    options?: { shouldContinue?: () => boolean },
  ): Promise<{ queued: number; remaining: number }> => {
    const stillGoing = (): boolean => !options?.shouldContinue || options.shouldContinue();
    const waking = outbox.filter((entry): entry is RemoteOutboxEntry =>
      entry.target.kind === "remote"
      && !inFlight.has(entry.key)
      && entry.wake.spawnKind !== "peer"
      && entry.wake.routeQuietly !== true);
    const toHandOff = waking.filter((entry) => entry.handedOffAt == null && now() - entry.firstQueuedAt < GIVE_UP_AFTER_MS);
    const toAskAbout = handedOffToAsk();
    let queued = 0;
    let remaining = 0;
    // Wakes still here first: one not taken stays for this computer's own
    // retry when it is awake (`remaining`).
    for (const entry of toHandOff) {
      if (!stillGoing()) {
        remaining += 1;
        continue;
      }
      // Delivered or given up meanwhile: nothing left of it here.
      if (!outbox.some((candidate) => candidate.key === entry.key)) continue;
      const outcome = await sendToCloudQueue(entry, enqueue);
      if (outcome === "delivered" || outcome === "queued" || outcome === "held") {
        queued += 1;
        logger?.info("cross_scope_chats.handed_off_to_cloud_queue", { key: entry.key, machineKey: entry.target.machineKey });
      } else if (outcome === null || outcome === "not_cloud" || outcome === "failed") {
        remaining += 1;
      }
    }
    // Then the ones the queue already held before this rest, asked what became
    // of them: never counted as left here, whatever the answer.
    await askAbout(toAskAbout, enqueue, stillGoing);
    return { queued, remaining };
  };

  /**
   * Earliest retry timestamp among undelivered waking outbox entries: remote
   * ones (non-cloud targets like an offline laptop, or entries that could not
   * yet be handed off to the account queue) and local ones past the awake hold
   * (`LOCAL_DELIVERY_HOLD_MS`). No timer wakes a sleeping computer for them.
   * Null when none remain.
   */
  const nextRemoteRetryAt = (): number | null => {
    let earliest: number | null = null;
    for (const entry of outbox) {
      if (entry.wake.spawnKind === "peer" || entry.wake.routeQuietly === true) continue;
      if (now() - entry.firstQueuedAt >= GIVE_UP_AFTER_MS) continue;
      // The account's queue delivers it: nothing here to wake for.
      if (entry.handedOffAt != null) continue;
      if (earliest == null || entry.nextAttemptAt < earliest) earliest = entry.nextAttemptAt;
    }
    for (const entry of remoteTerminalWatchFinalOutbox) {
      if (now() - entry.firstQueuedAt >= GIVE_UP_AFTER_MS) continue;
      if (earliest == null || entry.nextAttemptAt < earliest) earliest = entry.nextAttemptAt;
    }
    return earliest;
  };

  let timer: ReturnType<typeof setInterval> | null = null;
  return {
    router,
    locateChat,
    locateChatBootingIfFound,
    findChat,
    runtimesForParentChildren,
    rememberLocalCaller,
    recordRemoteChild,
    noteRemoteChildWorking,
    markRemoteChildStarted,
    remoteChild,
    workingCloudChildren,
    closeCardsOfLostChild,
    bindRemoteChild,
    countActiveRemoteChildren,
    rebindRemoteChildrenParent,
    parentReboundSince,
    parentCascadeDeletedSince,
    reportForRemoteChild,
    deleteOrphanedRemoteSubagent,
    recordMovedParentGrant,
    acceptRemoteWake,
    createProvisionalRemoteTerminalWatch,
    reserveProvisionalRemoteTerminalWatch,
    updateProvisionalRemoteTerminalWatchTarget,
    finalizeRemoteTerminalWatch,
    retireRemoteTerminalWatch,
    retireMatchingRemoteTerminalWatches,
    findRemoteTerminalWatchGrant,
    listActiveRemoteTerminalWatchGrants,
    retireRemoteTerminalWatchesForChat,
    countActiveRemoteTerminalWatches,
    listRemoteTerminalWatches,
    unwatchRemoteTerminalWatches,
    deliverRemoteTerminalWatchWake,
    enqueueRemoteTerminalWatchFinalWake,
    checkExpiredRemoteTerminalWatches,
    handoffRemoteToCloudQueue,
    askAboutHandedOffWakes,
    /** True while the account's queue holds a wake still worth asking about. */
    hasHandedOffWakes: (): boolean => handedOffToAsk().length > 0,
    nextRemoteRetryAt,
    pump,
    /**
     * True while an outbox delivery is actively running (including waking a
     * remote parent) or a local same-machine delivery queued in the last
     * `LOCAL_DELIVERY_HOLD_MS`. Older entries keep retrying while awake (and
     * after a wake, from disk) but no longer hold a DAEX Cloud computer awake:
     * one that keeps failing must not bill all day.
     */
    hasActiveDeliveries(): boolean {
      const at = now();
      return inFlight.size > 0
        || remoteTerminalWatchFinalInFlight.size > 0
        || outbox.some((entry) =>
          entry.target.kind === "local" && at - entry.firstQueuedAt < LOCAL_DELIVERY_HOLD_MS);
    },
    start(): void {
      if (timer) return;
      const runExpiry = () => {
        void checkExpiredRemoteTerminalWatches().catch((error: unknown) => {
          logger?.warn("cross_scope_chats.remote_terminal_watch_expiry_failed", { error: errorMessage(error) });
        });
      };
      timer = setInterval(() => {
        if (deletedParentsDirty) saveDeletedParents();
        void pump();
        void cardSender?.retryDue();
        runExpiry();
      }, PUMP_INTERVAL_MS);
      timer.unref?.();
      if (outbox.length || remoteTerminalWatchFinalOutbox.length) void pump();
      runExpiry();
    },
    stop(): void {
      if (timer) clearInterval(timer);
      timer = null;
      if (deletedParentsDirty) saveDeletedParents();
      if (remoteTerminalWatchesDirty) saveRemoteTerminalWatchGrants();
      deletedParentsDirty = false;
      deletedParentsLoaded = false;
      deletedParentsCorruptPending = false;
      deletedParentsReadFailed = false;
      deletedParentsTracker = createFileVersionTracker(deletedParentsPath);
      activeMirroredCards.clear();
      pendingAnsweredMirroredCards.clear();
      reboundParents.clear();
      cascadeDeletedParents.clear();
      deletedParents.clear();
      pendingTombstonedOpens.clear();
      remoteWatchGrantLocks.clear();
      cardSender?.clear();
    },
  };
}
