/**
 * Messages a person sent to an EXISTING chat on this ADE Cloud computer
 * while the computer slept (`POST /cloud/chats/:m/:c/messages`). The server
 * keeps them; this brain claims each one, sends it once, and reports it.
 *
 * A drain runs at brain start, when the computer wakes from a sleep
 * (`cloudKeepAwake` `onWoke`), and when the server runs
 * `ade cloud messages drain --json` after it woke the computer. No timer: a
 * round that could not finish waits for the next of these.
 *
 * Each chat's messages go in order, one at a time, and only to an idle chat.
 * Chats go side by side, at most `CHAT_PARALLEL` at once. A chat whose
 * provider is not signed in here waits for the person's sign-in, which the
 * message shows (`waiting_for_sign_in` + `signIn`), as a launch does.
 * The journal (`<ADE_HOME>/cloud/chat-messages.json`) makes a restart safe:
 * a message is never sent twice (`deliverInOrder`).
 *
 * A message for an agent CLI is typed at the CLI's prompt through the same
 * path the Work input box uses (`typeIntoAgentCliWhenFree`): typed now when
 * the prompt is free, else held on this brain and typed at the CLI's next
 * free prompt. After a cold restart the send resumes the saved CLI session.
 */

import path from "node:path";
import {
  CLOUD_CHAT_MESSAGE_TTL_MS,
  CLOUD_CHAT_NOT_RESTORED_ERROR,
  type CloudChatMessageAttachment,
  type CloudComputerQueuedMessage,
} from "../../../../account-directory/src/cloud/contract";
import type { CloudApiClient } from "../../../../desktop/src/shared/cloudApiClient";
import {
  CHAT_QUEUE_JOURNAL_KEY,
  cliBatchId,
  cliSignInReceipt,
  withDrainingJournal,
  deliverInOrder,
  readMessageJournal,
  writeMessageJournal,
  type MessageChannel,
} from "../account/cloudLaunchMessages";
import { INITIAL_PROVIDER_LOGIN_SYNC_WAIT_MS, SIGN_IN_WAIT_MS, waitForSignIn, verifyCloudSendConnection, type CloudConnectionReaders, type SignInWaitDeps } from "../account/cloudLaunchSignInWait";
import { withTimeout } from "../../../../desktop/src/main/services/shared/withTimeout";
import { saveCloudFiles, withAttachmentPaths, type SavedCloudFile } from "./cloudAttachmentFiles";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { isConnectionRoute, isOpenCodeConnectionModel, savedOpenCodeConnection } from "../../../../desktop/src/shared/connectionRoute";
import { sameConsoleSelection, CLOUD_CONNECTION_MISMATCH } from "../../../../desktop/src/shared/cloudConnectionRoute";
import { CLOUD_QUEUE_MESSAGE_ID_PATTERN } from "../../../../desktop/src/shared/adeCloud/chatQueue";
import type { BotAskArgs, BotAskResult } from "../../../../desktop/src/shared/types/bots";
import type { ExternalWakeDeliveryResult, ExternalWakeUndeliveredReason } from "../../../../desktop/src/main/services/chat/externalChats";
import { resolveProjectAdeDir } from "../../../../desktop/src/shared/adeDirNames";
import { cloudFreezeRefusalError } from "../power/cloudDeleteFreeze";
import type { HoldCloudWork } from "../power/cloudKeepAwake";
import { chatRestoreSettled } from "./cloudChatRestore";
import { applyPickedChatSettings, type ApplyChatSettings } from "./queuedChatSettings";

type Logger = {
  info: (event: string, meta?: Record<string, unknown>) => void;
  warn: (event: string, meta?: Record<string, unknown>) => void;
};

/** Chats whose messages go side by side. */
const CHAT_PARALLEL = 4;

function savedOpenCodeChatMatches(message: CloudComputerQueuedMessage, saved: Awaited<ReturnType<CloudConnectionReaders["chatRoute"]>>): boolean {
  return !!saved && saved.provider === "opencode" && message.provider === "opencode" && !message.connectionPresetId
    && !saved.presetId && !saved.credentialId && !saved.instanceId
    && sameConsoleSelection(message.openCodeSelection, saved.openCodeSelection)
    && saved.connectionKeyVersion === message.connectionKeyVersion && (saved.modelId ?? saved.model) === message.modelId
    && !!(message.openCodeSelection || savedOpenCodeConnection(message.modelId, message.connectionKeyVersion));
}
/** A round that left messages runs again after these waits (then the next wake drains). */
const RETRY_DELAYS_MS = [3_000, 10_000, 30_000, 2 * 60_000, 5 * 60_000] as const;

export type LocatedCloudChat =
  | { projectId: string; rootPath: string; chatId?: string }
  | { wait: true };

export type CloudChatQueueDeps = {
  instanceId: string;
  /** `<ADE_HOME>`: the journal is `<ADE_HOME>/cloud/chat-messages.json`. */
  adeHome: string;
  logger: Logger;
  api: () => Promise<CloudApiClient | null>;
  /**
   * The project on this computer that holds the chat: the message's own
   * project id when this brain knows it, else the project whose chats include
   * it. May return a replacement `chatId` (e.g. a scout computer's single chat)
   * or `{ wait: true }` when the chat is still booting and must retry later.
   * Null when no project here has the chat.
   */
  locateChat: (message: CloudComputerQueuedMessage) => Promise<LocatedCloudChat | null>;
  /**
   * The chat is not on this computer, but its lane may be (the account sent the
   * message here so the lane keeps one computer): restores the chat's saved
   * copy into that lane, with its own id. Null when the lane is not here;
   * `wait` while this computer's launch still makes it.
   */
  restoreChat?: (message: CloudComputerQueuedMessage) => Promise<LocatedCloudChat | null>;
  /** Read the saved provider, model and sign-in route together after wake or restore. */
  chatRoute: CloudConnectionReaders["chatRoute"];
  /** Resolves when the chat has no running turn (an event wait, never a poll); false at the wait's limit. */
  waitForChatIdle: (projectId: string, sessionId: string) => Promise<boolean>;
  sendChatMessage: (projectId: string, sessionId: string, message: { text: string; clientSendId: string; clientSubmittedAtMs?: number; attachments?: QueuedFile[]; compactFirst?: boolean }) => Promise<void>;
  /**
   * Applies the model and the settings picked with a message to the chat
   * (its `updateSession`) before the message goes. Chats only: a CLI ignores
   * them. Left out, nothing is applied.
   */
  applyChatSettings?: ApplyChatSettings;
  /** `cli`: a tracked agent CLI, including one that needs resuming. */
  sessionKind?: (projectId: string, sessionId: string) => Promise<"chat" | "cli">;
  /** Verify a queued key selection even when the terminal process is already running. */
  cliRoute?: CloudConnectionReaders["cliRoute"];
  /** Types the text at the CLI's prompt (`typeIntoAgentCliWhenFree` with `holdUntilFree`). */
  typeIntoCli?: (projectId: string, sessionId: string, message: { text: string; clientMessageId: string; onSignInSettled?: (submitted: boolean) => void }) => Promise<import("../../../../desktop/src/shared/types/sessions").AgentCliTypeOutcome>;
  /** The provider sign-in wait (`cloudLaunchSignInWait.ts`); left out, nothing waits. */
  signIn?: SignInWaitDeps;
  /**
   * DAEX Scouts: a queued ask (`origin: "bot"` with `botAsk`) goes to the
   * scouts host as an ask (`acceptBotAsk`, idempotent by request id), never
   * into the chat as plain text. Left out: such a message fails with a sentence.
   */
  acceptBotAsk?: (ask: BotAskArgs) => Promise<BotAskResult>;
  /**
   * Remote child/scout completion wakes handed off through the account's
   * message queue (`origin: "wake"` with `remoteWake`) go straight to
   * `crossScopeChats.acceptRemoteWake`, never into the chat as plain text.
   */
  acceptRemoteWake?: (payload: unknown) => Promise<ExternalWakeDeliveryResult>;
  /** Holds the computer awake for one named step, up to `ttlMs`. */
  holdFor?: HoldCloudWork;
  sleep?: (ms: number) => Promise<void>;
  /** The clock a queued wake's give-up time is read against. */
  now?: () => number;
};

export type CloudChatQueueDrainResult = {
  /** Messages the server listed for this computer. */
  listed: number;
  /** True when every listed message was settled (sent, failed or not this computer's). */
  done: boolean;
  /** The list could not be read (an older server, no account session, the network). */
  error?: string;
};

export type CloudChatMessageQueue = {
  /**
   * One drain round. A call while a round runs waits for it and starts one
   * more after it, so a message queued during the round is not missed.
   */
  drain: (reason: string) => Promise<CloudChatQueueDrainResult>;
};

/** A file a queued message carries, downloaded here. */
type QueuedFile = SavedCloudFile;

/** A runtime that could not resume the saved process left the message untyped. */
const CLI_ENDED_SENTENCE = "The CLI stopped before it could receive the message. Open the CLI and send the message again.";

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const REMOTE_WAKE_GAVE_UP = "This report waited past its give-up time and never reached the chat.";

/**
 * The reason a queued remote wake its receiver will never take is settled
 * failed with. The account keeps only this string (the message's `error`) and
 * hands it back to the wake's sender when it next asks, which reads it with
 * `readRemoteWakeUndeliveredReason`: the two keep one format.
 */
export function remoteWakeRejectedError(outcome: Extract<ExternalWakeUndeliveredReason, "parent_gone" | "refused">): string {
  return `Remote wake rejected (${outcome}).`;
}

/**
 * Why a wake the account's queue settled failed never arrived, from the error
 * its receiver reported (`remoteWakeRejectedError`). Anything else (it waited
 * past its give-up time, `REMOTE_WAKE_GAVE_UP`, or no error) reads as given up.
 */
export function readRemoteWakeUndeliveredReason(error: string | null | undefined): ExternalWakeUndeliveredReason {
  const text = error ?? "";
  if (text.includes(remoteWakeRejectedError("parent_gone"))) return "parent_gone";
  return text.includes(remoteWakeRejectedError("refused")) ? "refused" : "gave_up";
}

/**
 * When a queued wake is given up unsent: its sender's own give-up time
 * (`giveUpAt`, inside the wake), and never later than a day after the account
 * took it, as the account fails any message that waits a day. A wake held for
 * its child's handshake is claimed again at every drain, which keeps its row
 * fresh on the account, so only this ends it.
 */
function remoteWakeGiveUpAt(message: CloudComputerQueuedMessage): number {
  const giveUpAt = message.remoteWake?.wake.giveUpAt;
  const fromSender = typeof giveUpAt === "number" && Number.isFinite(giveUpAt) ? giveUpAt : Number.POSITIVE_INFINITY;
  const fromAccount = message.createdAt > 0 ? message.createdAt + CLOUD_CHAT_MESSAGE_TTL_MS : Number.POSITIVE_INFINITY;
  return Math.min(fromSender, fromAccount);
}

async function downloadAttachments(
  api: CloudApiClient,
  rootPath: string,
  messageId: string,
  attachments: readonly CloudChatMessageAttachment[],
): Promise<QueuedFile[]> {
  if (!attachments.length) return [];
  if (!CLOUD_QUEUE_MESSAGE_ID_PATTERN.test(messageId)) throw new Error("The message has an id this computer can't keep files under.");
  return await saveCloudFiles(
    path.join(resolveProjectAdeDir(rootPath), "attachments", `chat-message-${messageId}`),
    attachments,
    (file) => api.readLaunchFile(file.launchId, file.fileId),
    "message",
  );
}

export function createCloudChatMessageQueue(deps: CloudChatQueueDeps): CloudChatMessageQueue {
  const { logger, instanceId } = deps;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  }));
  const journalFile = path.join(deps.adeHome, "cloud", "chat-messages.json");
  /** Holds the computer awake for one step; with no keep-awake, just runs it. */
  const holdFor: HoldCloudWork = deps.holdFor ?? ((_reason, _ttlMs, run) => run());
  let running: Promise<CloudChatQueueDrainResult> | null = null;
  let again = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retries = 0;

  const round = async (reason: string): Promise<CloudChatQueueDrainResult> => {
    const api = await deps.api().catch(() => null);
    if (!api) return { listed: 0, done: false, error: "not_signed_in" };
    let messages: CloudComputerQueuedMessage[];
    try {
      messages = await api.computerMessages(instanceId);
    } catch (error) {
      logger.warn("cloud.chat_queue_read_failed", { reason, error: errorText(error) });
      return { listed: 0, done: false, error: errorText(error).slice(0, 200) };
    }
    const journal = readMessageJournal(journalFile, CHAT_QUEUE_JOURNAL_KEY, logger);
    // A message the server no longer lists is settled there: its journal row goes.
    const listedIds = new Set(messages.map((message) => message.messageId));
    const before = Object.keys(journal.claims).length;
    for (const id of Object.keys(journal.claims)) if (!listedIds.has(id)) delete journal.claims[id];
    for (const id of Object.keys(journal.batches ?? {})) if (!listedIds.has(id)) delete journal.batches![id];
    journal.attempted = journal.attempted.filter((id) => listedIds.has(id));
    journal.sent = journal.sent.filter((id) => listedIds.has(id));
    if (Object.keys(journal.claims).length !== before) writeMessageJournal(journalFile, journal);
    if (!messages.length) return { listed: 0, done: true };
    logger.info("cloud.chat_queue_drain", { reason, listed: messages.length });

    const byChat = new Map<string, CloudComputerQueuedMessage[]>();
    // Wakes and bot asks drain separately but still delimit user batches.
    const boundaries = new Map<string, number>();
    const segment = new Map<string, number>();
    for (const message of [...messages].sort((a, b) => a.seq - b.seq)) {
      const address = message.machineKey + "/" + message.chatId;
      if (message.origin) boundaries.set(address, (boundaries.get(address) ?? 0) + 1);
      segment.set(message.messageId, boundaries.get(address) ?? 0);
      // A scout's asks and remote child wakes keep their own order, apart from the person's messages to the same chat.
      const suffix = message.origin === "wake" && message.remoteWake
        ? "#wake"
        : message.origin === "bot" && message.botAsk
          ? "#bot"
          : "";
      const key = `${message.machineKey}/${message.chatId}${suffix}`;
      byChat.set(key, [...(byChat.get(key) ?? []), message]);
    }
    const chats = [...byChat.values()];
    let done = true;
    let next = 0;
    /**
     * A scout's queued asks: each goes to the scouts host once (the journal
     * keeps a restart from sending one twice; the host is idempotent by request
     * id too). The host queues it behind the scout's turn itself, so nothing
     * waits for an idle chat here.
     */
    const deliverBotAsks = async (list: CloudComputerQueuedMessage[]): Promise<boolean> => {
      const sessionId = list[0]!.chatId;
      const logMeta = { chatId: sessionId, reason, botAsk: true };
      return await deliverInOrder(list, {
        journal,
        saveJournal: () => writeMessageJournal(journalFile, journal),
        claim: async (messageId, claimId) => {
          await api.claimComputerMessage(instanceId, messageId, claimId);
        },
        report: async (messageId, claimId, state, error) => {
          await api.reportComputerMessage(instanceId, messageId, { claimId, state, sessionId, ...(error ? { error } : {}) });
        },
        beforeSend: async () => (deps.acceptBotAsk
          ? { kind: "go" }
          : { kind: "failed", error: `This computer's ${BRAND.NAME} can't take ${BRAND.BOT_NOUN} asks. Update ${BRAND.NAME}, then ask again.` }),
        waitIdle: async () => true,
        send: async (message) => {
          const envelope = message.botAsk!;
          const result = await deps.acceptBotAsk!({
            botId: envelope.botId as BotAskArgs["botId"],
            text: message.text,
            requestId: envelope.requestId,
            hops: envelope.hops,
            from: envelope.from as BotAskArgs["from"],
            replyTo: envelope.replyTo,
          });
          if (!result.accepted) throw new Error(result.message);
        },
        logger,
        logMeta,
      });
    };
    /**
     * Queued remote child/scout completion wakes (`origin: "wake"`): each goes
     * through `acceptRemoteWake` (which verifies `wakeToken` and dedupes by
     * child turn id). Transient outcomes (`pending`, `failed`) leave the row
     * claimed for retry instead of settling it as failed, until the wake's
     * give-up time (`remoteWakeGiveUpAt`): then it is failed, never delivered
     * late, and its sender learns so when it next asks the account.
     */
    const deliverRemoteWakes = async (list: CloudComputerQueuedMessage[]): Promise<boolean> => {
      const sessionId = list[0]!.chatId;
      const logMeta = { chatId: sessionId, reason, remoteWake: true };
      const channel: MessageChannel<CloudComputerQueuedMessage> = {
        journal,
        saveJournal: () => writeMessageJournal(journalFile, journal),
        claim: async (messageId, claimId) => {
          await api.claimComputerMessage(instanceId, messageId, claimId);
        },
        report: async (messageId, claimId, state, error) => {
          await api.reportComputerMessage(instanceId, messageId, { claimId, state, sessionId, ...(error ? { error } : {}) });
        },
        beforeSend: async (message) => {
          if (!deps.acceptRemoteWake) return { kind: "failed", error: `This computer's ${BRAND.NAME} can't accept queued child wakes.` };
          // Past its give-up time it is given up unsent, as its sender's own outbox would.
          if (now() >= remoteWakeGiveUpAt(message)) return { kind: "failed", error: REMOTE_WAKE_GAVE_UP };
          return { kind: "go" };
        },
        waitIdle: async () => true,
        // A completion dedupes by child turn id, and an "awaiting you" notice by
        // the same ids where it lands (a chat's transcript, or the record of
        // notices typed at a CLI's prompt), so one a restart cut short is sent again.
        replayAttempted: () => true,
        send: async (message) => {
          const outcome = await deps.acceptRemoteWake!(message.remoteWake);
          if (outcome === "delivered") return;
          if (outcome === "pending" || outcome === "failed") {
            if (now() >= remoteWakeGiveUpAt(message)) throw new Error(`${REMOTE_WAKE_GAVE_UP} (${outcome})`);
            throw Object.assign(new Error(`Remote wake delivery deferred (${outcome}).`), { code: "turn_in_flight" });
          }
          // The sender reads the outcome back out of this reason (`readRemoteWakeUndeliveredReason`).
          throw new Error(remoteWakeRejectedError(outcome));
        },
        logger,
        logMeta,
      };
      // Each wake goes on its own: they are independent, and deduped by the
      // child's turn id where they land, so one held for its child's handshake
      // must not hold up the ones queued after it. A person's messages stay
      // strictly in order (`deliverChat`).
      let finished = true;
      for (const message of [...list].sort((a, b) => a.seq - b.seq)) {
        if (!(await deliverInOrder([message], channel))) finished = false;
      }
      return finished;
    };
    const deliverChat = async (list: CloudComputerQueuedMessage[]): Promise<boolean> => {
      if (list.every((message) => message.origin === "wake" && message.remoteWake)) return await deliverRemoteWakes(list);
      if (list.every((message) => message.origin === "bot" && message.botAsk)) return await deliverBotAsks(list);
      const first = list[0]!;
      const sessionId = first.chatId;
      const logMeta = { chatId: sessionId, reason };
      const report = async (messageId: string, claimId: string, report: Parameters<CloudApiClient["reportComputerMessage"]>[2]) => {
        await api.reportComputerMessage(instanceId, messageId, { ...report, claimId });
      };
      let located: LocatedCloudChat | null | undefined;
      let notHere = "This chat is not on its computer any more. Send the message again.";
      const locate = async (): Promise<LocatedCloudChat | null> => {
        if (located === undefined) {
          const find = async (): Promise<LocatedCloudChat | null> => {
            // A chat being restored has its row before its history: not here until that ended.
            await chatRestoreSettled(sessionId);
            const here = await deps.locateChat(first);
            if (here || !first.laneId || first.targetKind === "cli" || !deps.restoreChat) return here;
            return await deps.restoreChat(first).catch((error: unknown) => {
              notHere = CLOUD_CHAT_NOT_RESTORED_ERROR;
              throw error;
            });
          };
          located = await find().catch((error: unknown) => {
            logger.warn("cloud.chat_queue_locate_failed", { ...logMeta, error: errorText(error) });
            return null;
          });
        }
        return located;
      };
      const targetSessionId = (where: { projectId: string; rootPath: string; chatId?: string }): string =>
        where.chatId?.trim() || sessionId;
      let kind: "chat" | "cli" | undefined;
      const kindOf = async (projectId: string, chatId: string) => {
        kind ??= deps.sessionKind ? await deps.sessionKind(projectId, chatId).catch(() => "chat" as const) : "chat";
        return kind;
      };
      return await deliverInOrder(list, {
        journal,
        saveJournal: () => writeMessageJournal(journalFile, journal),
        claim: async (messageId, claimId) => {
          await api.claimComputerMessage(instanceId, messageId, claimId);
        },
        report: async (messageId, claimId, state, error) => {
          await report(messageId, claimId, { claimId, state, sessionId, ...(error ? { error } : {}) });
        },
        beforeSend: async (message, claimId) => {
          const where = await locate();
          if (!where) return { kind: "failed", error: notHere };
          if ("wait" in where) return { kind: "stop" };
          const chatId = targetSessionId(where);
          const sessionKind = await kindOf(where.projectId, chatId);
          // The PTY service handles resume, provider login and prompt readiness.
          if (sessionKind === "cli") return deps.typeIntoCli ? { kind: "go" } : { kind: "failed", error: `This computer's ${BRAND.NAME} can't type into a CLI. Update ${BRAND.NAME}, then send the message again.` };
          const saved = await deps.chatRoute(where.projectId, chatId).catch(() => null);
          if (message.openCodeSelection || saved?.openCodeSelection || message.connectionKeyVersion !== undefined
            || (saved?.provider === "opencode" && isOpenCodeConnectionModel(saved.modelId ?? saved.model))) {
            return savedOpenCodeChatMatches(message, saved)
              ? { kind: "go" } : { kind: "failed", error: CLOUD_CONNECTION_MISMATCH };
          }
          if (message.connectionPresetId || isConnectionRoute(saved?.presetId) || isConnectionRoute(message.settings?.presetId)) {
            return message.connectionPresetId && saved?.presetId === message.connectionPresetId
              ? { kind: "go" } : { kind: "failed", error: CLOUD_CONNECTION_MISMATCH };
          }
          const provider = message.provider ?? saved?.provider;
          if (!provider) return { kind: "failed", error: "This chat is not on its computer any more. Send the message again." };
          // As at boot, Claude and Codex SDK chats must pass the host's API route check.
          // Signing in to a subscription can never unblock that chat, but for Codex a
          // bounded vault/login sync lets a freshly saved Cloud OPENAI_API_KEY land first.
          if (!deps.signIn || provider === "claude") return { kind: "go" };
          if (provider === "codex") {
            if (deps.signIn.waitForProviderLoginSync) {
              await holdFor("chat_message_sign_in", SIGN_IN_WAIT_MS, () => withTimeout(
                deps.signIn!.waitForProviderLoginSync!("codex").catch((error: unknown) => {
                  logger.warn("cloud.chat_queue_codex_sync_failed", { ...logMeta, error: errorText(error) });
                }),
                INITIAL_PROVIDER_LOGIN_SYNC_WAIT_MS,
              ));
            }
            return { kind: "go" };
          }
          const modelId = message.modelId ?? saved?.modelId ?? null;
          const waited = await holdFor("chat_message_sign_in", SIGN_IN_WAIT_MS + 10 * 60_000, () => waitForSignIn(deps.signIn!, provider, {
            route: saved?.provider === provider ? {
              presetId: saved.presetId, credentialId: saved.credentialId, instanceId: saved.instanceId,
            } : undefined,
            show: async (signIn) => {
              try {
                await report(message.messageId, claimId, { claimId, state: "waiting_for_sign_in", sessionId, signIn });
                return true;
              } catch (error) {
                logger.warn("cloud.chat_queue_sign_in_report_failed", { ...logMeta, error: errorText(error) });
                return false;
              }
            },
            // Back to `sending`: every client drops the sign-in card.
            ready: async () => {
              await report(message.messageId, claimId, { claimId, state: "sending", sessionId }).catch((error: unknown) => {
                logger.warn("cloud.chat_queue_sign_in_report_failed", { ...logMeta, error: errorText(error) });
              });
            },
            logMeta,
          }, sleep, modelId));
          // `switched` needs a `switchedTo` hook, which a queued message has none of (only a launch moves to a free model).
          if (waited.kind === "ready" || waited.kind === "switched") return { kind: "go" };
          if (waited.kind === "cancelled") return { kind: "stop" };
          return { kind: "failed", error: waited.error };
        },
        waitIdle: async () => {
          const where = await locate();
          if (!where || "wait" in where) return false;
          const chatId = targetSessionId(where);
          // A CLI's queued text is held on the brain and typed at its next free prompt.
          if ((await kindOf(where.projectId, chatId)) === "cli") return true;
          return await deps.waitForChatIdle(where.projectId, chatId);
        },
        combineCli: (first, next) => kind === "cli" && !first.origin && !next.origin
          && first.connectionPresetId === next.connectionPresetId
          && sameConsoleSelection(first.openCodeSelection, next.openCodeSelection) && first.connectionKeyVersion === next.connectionKeyVersion
          && (!first.connectionKeyVersion || (first.provider === next.provider && first.modelId === next.modelId))
          && first.targetKind !== "chat" && next.targetKind !== "chat"
          && segment.get(first.messageId) === segment.get(next.messageId),
        send: async (message, batch) => {
          const where = await locate();
          if (!where || "wait" in where) throw new Error("This chat is not on its computer any more.");
          const chatId = targetSessionId(where);
          if ((await kindOf(where.projectId, chatId)) === "cli" && deps.typeIntoCli) {
            const parts: string[] = [];
            for (const row of batch) {
              const files = await downloadAttachments(api, where.rootPath, row.messageId, row.attachments ?? []);
              parts.push(withAttachmentPaths(row.text, files));
            }
            const freeze = cloudFreezeRefusalError();
            if (freeze) throw freeze;
            await verifyCloudSendConnection(deps, deps.signIn?.providerReady, message, where.projectId, chatId, true);
            const outcome = await deps.typeIntoCli(where.projectId, chatId, {
              text: parts.join("\n\n"),
              clientMessageId: cliBatchId(batch, message.clientSendId || message.messageId),
              onSignInSettled: cliSignInReceipt(journalFile, journal, batch, logger, () => { void requestDrain("cli_sign_in"); }),
            });
            if (outcome === "ended") throw new Error(CLI_ENDED_SENTENCE);
            // No durable receipt yet. Keep this claim and batch together for the next drain.
            if (outcome === "deferred" || outcome === "held_for_sign_in") throw Object.assign(new Error("The CLI is busy."), { code: "turn_in_flight" });
            return;
          }
          const attachments = await downloadAttachments(api, where.rootPath, message.messageId, message.attachments ?? []);
          if (message.connectionPresetId || message.openCodeSelection || message.connectionKeyVersion !== undefined) {
            const current = await deps.chatRoute(where.projectId, chatId);
            if (!current || (current.presetId ?? undefined) !== message.connectionPresetId
              || (message.connectionKeyVersion ? !savedOpenCodeChatMatches(message, current)
                : !sameConsoleSelection(current.openCodeSelection, message.openCodeSelection))) throw new Error(CLOUD_CONNECTION_MISMATCH);
          }
          // "Compact first" goes with this send only; the rest are the chat's settings. A setting the chat
          // refuses must not lose the message (it goes on the chat's current settings), unless it changed
          // the chat's access level: then it is not sent (`applyPickedChatSettings`).
          const { compactFirst } = await applyPickedChatSettings({
            apply: deps.applyChatSettings,
            projectId: where.projectId,
            sessionId: chatId,
            settings: message.settings,
            modelId: message.modelId,
            logger,
            logEvent: "cloud.chat_queue_settings_failed",
            logMeta,
          });
          await verifyCloudSendConnection(deps, deps.signIn?.providerReady, message, where.projectId, chatId, false);
          await deps.sendChatMessage(where.projectId, chatId, {
            text: message.text,
            clientSendId: message.clientSendId || message.messageId,
            // When the account took it: the chat then shows when the person sent it, not when the computer woke.
            clientSubmittedAtMs: message.createdAt,
            ...(attachments.length ? { attachments } : {}),
            ...(compactFirst !== undefined ? { compactFirst } : {}),
          });
        },
        logger,
        logMeta,
      });
    };
    const worker = async () => {
      while (next < chats.length) {
        const list = chats[next++]!;
        const finished = await deliverChat(list).catch((error: unknown) => {
          logger.warn("cloud.chat_queue_chat_failed", { reason, error: errorText(error) });
          return false;
        });
        if (!finished) done = false;
      }
    };
    await withDrainingJournal(journalFile, journal, () =>
      Promise.all(Array.from({ length: Math.min(CHAT_PARALLEL, chats.length) }, worker)));
    logger.info("cloud.chat_queue_drained", { reason, listed: messages.length, done });
    return { listed: messages.length, done };
  };

  /**
   * A round that left messages (a claim or a list that failed for a moment)
   * runs again a few times, so a message never waits for the next wake. The
   * timer never holds the computer awake or the process open.
   */
  const retryLater = (result: CloudChatQueueDrainResult) => {
    if (result.done) {
      retries = 0;
      return;
    }
    if (result.error === "not_signed_in" || retryTimer || retries >= RETRY_DELAYS_MS.length) return;
    const delayMs = RETRY_DELAYS_MS[retries++]!;
    logger.info("cloud.chat_queue_retry_scheduled", { attempt: retries, delayMs });
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void requestDrain("retry");
    }, delayMs);
    retryTimer.unref?.();
  };

  const drain = (reason: string): Promise<CloudChatQueueDrainResult> => {
    // A new wake or a new message gets its own tries, from the first delay.
    if (reason !== "retry") {
      retries = 0;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      let result: CloudChatQueueDrainResult;
      do {
        again = false;
        // Held awake through the round; only count as use when messages were
        // actually present, so empty start/wake/retry drains never reset idle.
        result = await holdFor("chat_messages", 10 * 60_000, () => round(reason), {
          noteUse: (outcome) => outcome.listed > 0,
        });
      } while (again);
      return result;
    })().finally(() => {
      running = null;
    });
    void running.then(retryLater, () => {});
    return running;
  };

  const requestDrain = (reason: string) => drain(reason).catch((error: unknown) =>
    logger.warn("cloud.chat_queue_drain_failed", { reason, error: errorText(error) }));
  return { drain };
}
