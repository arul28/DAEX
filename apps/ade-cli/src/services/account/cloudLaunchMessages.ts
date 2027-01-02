/**
 * The messages a person sent to a server launch while its chat didn't exist
 * yet (the server keeps them). Once the chat started with the first one, the
 * cloud computer claims each of the others, sends it once, and reports it.
 */

import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { CloudApiError } from "../../../../desktop/src/shared/cloudApiClient";
import type { CloudBootLaunchDeps } from "./cloudBootLaunch";
import { verifyCloudSendConnection } from "./cloudLaunchSignInWait";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { CLOUD_COMPUTER_MOVE_DELETE_SENTENCE, CLOUD_COMPUTER_REMOVING_SENTENCE, CLOUD_COMPUTER_SLEEPING_SENTENCE, cloudFreezeRefusal } from "../power/cloudDeleteFreeze";

type MessageDeps = Pick<CloudBootLaunchDeps, "launchId" | "logger" | "stateFile" | "api" | "sendChatMessage" | "waitForChatIdle" | "typeIntoCli" | "connectionReaders" | "providerReady">;
/** The chat the queued messages go to; `cli`: a restored CLI, so each one is typed at its prompt. */
type MessageTarget = { sessionId: string; kind?: "cli" };

/**
 * Which messages this computer claimed and sent, so a restart never sends one
 * twice. `launchId` names the journal's owner: a launch id, or
 * `CHAT_QUEUE_JOURNAL_KEY` for the queue of existing chats.
 */
export type MessageJournal = {
  launchId: string;
  claims: Record<string, string>;
  /** First member of a deferred batch, keyed by each member's message id. */
  batches?: Record<string, string>;
  attempted: string[];
  sent: string[];
};

/** The journal key of the queue of existing chats (`cloudChatMessageQueue.ts`). */
export const CHAT_QUEUE_JOURNAL_KEY = "chat-queue";

// A release can land during a later drain. Update that drain's journal so
// another chat saving its own claim cannot overwrite the receipt.
const draining = new Map<string, MessageJournal>();

export async function withDrainingJournal<T>(file: string, journal: MessageJournal, run: () => Promise<T>): Promise<T> {
  draining.set(file, journal);
  try {
    return await run();
  } finally {
    if (draining.get(file) === journal) draining.delete(file);
  }
}

export function cliSignInReceipt(
  file: string, journal: MessageJournal, batch: readonly OrderedMessage[], logger: MessageDeps["logger"], drain?: () => void,
): (submitted: boolean) => void {
  const key = journal.launchId;
  const claims = batch.map(({ messageId }) => [messageId, journal.claims[messageId]] as const);
  return (submitted) => {
    if (submitted) {
      try {
        const current = draining.get(file) ?? readMessageJournal(file, key, logger);
        if (current.launchId !== key) return;
        const sent = claims.filter(([id, claim]) => claim && current.claims[id] === claim && !current.sent.includes(id));
        if (sent.length) {
          current.sent.push(...sent.map(([id]) => id));
          writeMessageJournal(file, current);
        }
      } catch (error) {
        logger.warn("cloud.cli_receipt_write_failed", { launchId: key, error: errorText(error) });
      }
    }
    return drain?.();
  };
}

/** A delivery that couldn't finish (the server didn't answer) is tried this many times, with a backoff; a later boot tries again. */
const DELIVERY_ATTEMPTS = 6;
const DELIVERY_FIRST_DELAY_MS = 2_000;

/** The 4xx answers a report is sent again after (a token on its way, a timeout, a busy server). */
const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([401, 408, 429]);

/** The server's own no (any other 4xx): final, so sending the report again changes nothing. */
export function isFinalRefusal(error: unknown): boolean {
  return error instanceof CloudApiError && error.status >= 400 && error.status < 500 && !RETRYABLE_STATUSES.has(error.status);
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function readMessageJournal(file: string, key: string, logger: MessageDeps["logger"]): MessageJournal {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<MessageJournal>;
    if (parsed.launchId === key && parsed.claims && Array.isArray(parsed.sent)) {
      return { launchId: key, claims: parsed.claims, batches: parsed.batches, attempted: Array.isArray(parsed.attempted) ? parsed.attempted : [], sent: parsed.sent };
    }
  } catch (error) {
    // None yet is nothing claimed. Unreadable is too, but say so.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") logger.warn("cloud_boot_launch.message_journal_unreadable", { launchId: key, error: errorText(error) });
  }
  return { launchId: key, claims: {}, attempted: [], sent: [] };
}

export function writeMessageJournal(file: string, journal: MessageJournal): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(journal), { mode: 0o600 });
  fs.renameSync(temp, file);
}

/** A send the chat refused because a turn runs (Codex's `turn_in_flight`). */
function isTurnInFlight(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "turn_in_flight";
}

const FREEZE_SENTENCES = [CLOUD_COMPUTER_SLEEPING_SENTENCE, CLOUD_COMPUTER_REMOVING_SENTENCE, CLOUD_COMPUTER_MOVE_DELETE_SENTENCE];

/**
 * A send the chat refused because this computer goes to sleep or is about to be deleted (`cloudDeleteFreeze.ts`;
 * the chat's refusal is only that sentence, with no code). It is sent at the wake, or once the computer stays.
 */
function isRefusedByFreeze(error: unknown): boolean {
  const text = errorText(error);
  return FREEZE_SENTENCES.some((sentence) => text.includes(sentence));
}

/** One queued message, as both queues list it. Its `text` is the owner's: never in a log. */
export type OrderedMessage = { messageId: string; seq: number; state: string; text: string };

/** Preserve existing dedupe keys for individual sends across upgrades. */
export function cliBatchId(batch: readonly OrderedMessage[], singleId: string): string {
  if (batch.length === 1 && singleId.length <= 128) return singleId;
  return "cloud-cli-batch:" + createHash("sha256").update(JSON.stringify(batch.map((row) => row.messageId))).digest("hex");
}

/** How one queue claims, reports and sends (a launch's messages, or an existing chat's). */
export type MessageChannel<M extends OrderedMessage> = {
  journal: MessageJournal;
  saveJournal: () => void;
  claim: (messageId: string, claimId: string) => Promise<void>;
  report: (messageId: string, claimId: string, state: "delivered" | "failed", error?: string) => Promise<void>;
  /** Waits until the chat's running turn is over; false when it still runs at the wait's limit. */
  waitIdle?: () => Promise<boolean>;
  /**
   * The send is idempotent (a child wake deduped by its turn id): a message a
   * restart left attempted but unconfirmed is sent again instead of failed.
   */
  replayAttempted?: (message: M) => boolean;
  /**
   * Runs after the claim and before the idle wait (a provider sign-in wait).
   * `stop` ends this round and keeps the claim; `failed` reports the message failed.
   */
  beforeSend?: (message: M, claimId: string) => Promise<{ kind: "go" } | { kind: "stop" } | { kind: "failed"; error: string }>;
  combineCli?: (first: M, next: M) => boolean;
  send: (message: M, batch: readonly M[]) => Promise<void>;
  logger: MessageDeps["logger"];
  /** Names the queue in log lines; never chat text. */
  logMeta: Record<string, unknown>;
};

/**
 * Sends one chat's queued messages, in order, each once: the claim is
 * written here before it is asked for, the send carries a client send id,
 * and a message this computer claimed but can't tell it sent (a restart
 * mid-send) is reported failed, never sent again. True only when nothing is
 * left to send.
 */
export async function deliverInOrder<M extends OrderedMessage>(messages: readonly M[], channel: MessageChannel<M>): Promise<boolean> {
  const { journal, logger, logMeta } = channel;
  let done = true;
  // A report that didn't land leaves the message `sending` on the server: not done, so it is
  // reported again (the journal says what to report). The server's own no is final.
  const finish = async (messageId: string, claimId: string, state: "delivered" | "failed", error?: string) => {
    await channel.report(messageId, claimId, state, error).catch((reportError: unknown) => {
      const final = isFinalRefusal(reportError);
      logger.warn("cloud_boot_launch.message_report_failed", { ...logMeta, final, error: errorText(reportError) });
      if (!final) done = false;
    });
  };
  // Persist before the request so a lost response can be retried under the same claim.
  const claim = async (message: M, claimId: string) => {
    journal.claims[message.messageId] = claimId;
    channel.saveJournal();
    return await channel.claim(message.messageId, claimId).then(() => "claimed" as const, (error: unknown) => {
      const final = isFinalRefusal(error);
      logger.warn("cloud_boot_launch.message_claim_failed", { ...logMeta, final, error: errorText(error) });
      return final ? "refused" as const : "retry" as const;
    });
  };
  const ordered = [...messages].sort((a, b) => a.seq - b.seq);
  for (let index = 0; index < ordered.length; index++) {
    const message = ordered[index]!;
    const mine = journal.claims[message.messageId];
    if ((message.state === "queued" || message.state === "sending" || message.state === "waiting_for_sign_in") && mine) {
      // Claimed here before: sent (say so), maybe sent (never again), or a claim whose answer was lost (send it now).
      if (journal.sent.includes(message.messageId)) {
        await finish(message.messageId, mine, "delivered");
        continue;
      }
      // Maybe sent: a chat message is never sent twice, but a channel whose send is
      // idempotent (`replayAttempted`) sends it again under the same claim.
      if (journal.attempted.includes(message.messageId) && !channel.replayAttempted?.(message)) {
        await finish(message.messageId, mine, "failed", `${BRAND.NAME} couldn't confirm this message reached the chat. Send it again if it isn't there.`);
        continue;
      }
    } else if (message.state === "waiting_for_sign_in") {
      return false;
    } else if (message.state !== "queued") {
      continue;
    }
    // Going to sleep, or about to be deleted: the chat refuses every send. Unclaimed, the message stays the
    // server's: it wakes the computer for it, or takes it along to the lane's next computer. A later round here
    // sends it if the computer stays.
    if (cloudFreezeRefusal()) {
      logger.info("cloud_boot_launch.messages_held_for_rest", logMeta);
      done = false;
      break;
    }
    const claimId = mine ?? randomBytes(18).toString("base64url");
    const claimed = await claim(message, claimId);
    // The server's no (sent or claimed elsewhere): not this computer's to send.
    if (claimed === "refused") continue;
    // A claim that didn't get through: stop here, so no later message goes before this one.
    if (claimed === "retry") {
      done = false;
      break;
    }
    if (channel.beforeSend) {
      const before = await channel.beforeSend(message, claimId);
      if (before.kind === "stop") {
        done = false;
        break;
      }
      if (before.kind === "failed") {
        await finish(message.messageId, claimId, "failed", before.error.slice(0, 300));
        continue;
      }
    }
    // Only to an idle chat, and before the attempt is written: a restart during
    // the wait finds the message claimed but not tried, so it is sent then.
    // A turn still running at the wait's limit: this round stops, the claim stays.
    if (channel.waitIdle && !(await channel.waitIdle())) {
      logger.warn("cloud_boot_launch.message_waits_for_turn", logMeta);
      done = false;
      break;
    }
    // Only user prompts for one CLI share a submit. Keep a deferred batch
    // intact even if new messages arrive before we get another free prompt.
    const batch = [message];
    let retry = false;
    const priorBatch = journal.batches?.[message.messageId];
    if (channel.combineCli && message.state !== "waiting_for_sign_in") {
      while (index + 1 < ordered.length) {
        const next = ordered[index + 1]!;
        const id = next.messageId;
        if (!channel.combineCli(message, next) || journal.batches?.[id] !== priorBatch
          || journal.sent.includes(id) || journal.attempted.includes(id)
          || !(next.state === "queued" || (next.state === "sending" && journal.claims[id]))) break;
        if (cloudFreezeRefusal()) return false;
        const status = await claim(next, journal.claims[id] ?? randomBytes(18).toString("base64url"));
        if (status === "retry") {
          if (priorBatch) return false;
          retry = true;
          break;
        }
        index++;
        if (status === "claimed") batch.push(next);
      }
    }
    if (cloudFreezeRefusal()) return false;
    const ids = batch.map((row) => row.messageId);
    // The hold could settle during claim, sign-in or idle waits.
    if (ids.some((id) => journal.sent.includes(id))) return false;
    journal.attempted.push(...ids.filter((id) => !journal.attempted.includes(id)));
    channel.saveJournal();
    try {
      await channel.send(message, batch);
    } catch (error) {
      if (isTurnInFlight(error) || isRefusedByFreeze(error)) {
        journal.attempted = journal.attempted.filter((id) => !ids.includes(id));
        if (channel.combineCli?.(message, message)) {
          journal.batches ??= {};
          for (const id of ids) journal.batches[id] = message.messageId;
        }
        channel.saveJournal();
        return false;
      }
      const reason = (BRAND.NAME + " couldn't send this message to the chat: " + errorText(error)).slice(0, 300);
      for (const id of ids) await finish(id, journal.claims[id]!, "failed", reason);
      if (retry) return false;
      continue;
    }
    journal.sent.push(...ids);
    channel.saveJournal();
    for (const id of ids) await finish(id, journal.claims[id]!, "delivered");
    if (retry) return false;
  }
  return done;
}

/**
 * Sends the messages the person sent while the launch's chat didn't exist
 * (`deliverInOrder`). The first message started the chat, so it is not one
 * of them. True only when the queue was read and nothing is left to send.
 */
export async function deliverQueuedMessages(deps: MessageDeps, projectId: string, target: MessageTarget, onSignInSettled?: () => void): Promise<boolean> {
  const { launchId, logger } = deps;
  const { sessionId } = target;
  const api = deps.api();
  const cli = target.kind === "cli";
  // Nothing to read or send with (no account session yet): the messages are still owed.
  if (!api || (cli ? !deps.typeIntoCli : !deps.sendChatMessage)) return false;
  const sendChatMessage = deps.sendChatMessage;
  const typeIntoCli = deps.typeIntoCli;
  const listed = await api.launchMessages(launchId).catch((error: unknown) => {
    logger.warn("cloud_boot_launch.messages_read_failed", { launchId, error: errorText(error) });
    return null;
  });
  if (!listed) return false;
  const file = `${deps.stateFile}.messages.json`;
  const journal = readMessageJournal(file, launchId, logger);
  const waitForChatIdle = deps.waitForChatIdle;
  return withDrainingJournal(file, journal, () => deliverInOrder(listed.messages.filter((message) => message.seq > 1), {
    journal,
    saveJournal: () => writeMessageJournal(file, journal),
    claim: async (messageId, claimId) => {
      await api.claimLaunchMessage(launchId, messageId, claimId);
    },
    report: async (messageId, claimId, state, error) => {
      await api.reportLaunchMessage(launchId, messageId, { claimId, state, sessionId, ...(error ? { error } : {}) });
    },
    // A CLI holds a message for a running turn itself (`holdUntilFree`).
    ...(waitForChatIdle && !cli ? { waitIdle: () => waitForChatIdle(projectId, sessionId) } : {}),
    combineCli: cli ? () => true : undefined,
    send: async (message, batch) => {
      const clientSendId = `launch-message-${launchId}-${message.messageId}`;
      // An older server may omit the launch pin. A session already using
      // a direct key must never receive that unverified follow-up.
      await verifyCloudSendConnection(deps.connectionReaders, deps.providerReady,
        listed.connection ?? { provider: null, modelId: null }, projectId, sessionId, cli);
      if (cli && typeIntoCli) {
        const outcome = await typeIntoCli(projectId, sessionId, {
          text: batch.map((row) => row.text).join("\n\n"),
          clientMessageId: cliBatchId(batch, clientSendId),
          onSignInSettled: cliSignInReceipt(file, journal, batch, logger, onSignInSettled),
        });
        if (outcome === "ended") throw new Error(`The CLI has ended, so ${BRAND.NAME} couldn't type this message.`);
        // No durable receipt yet. Keep this claim and batch together for the next drain.
        if (outcome === "deferred" || outcome === "held_for_sign_in") throw Object.assign(new Error("The CLI is busy."), { code: "turn_in_flight" });
        return;
      }
      await sendChatMessage!(projectId, sessionId, { text: message.text, clientSendId });
    },
    logger,
    logMeta: { launchId },
  }));
}

/** `deliverQueuedMessages`, tried again with a backoff until nothing is left; false when it still couldn't finish. */
export async function deliverQueuedMessagesWithRetry(
  deps: MessageDeps,
  projectId: string,
  target: MessageTarget,
  sleep: (ms: number) => Promise<void>,
  onSignInSettled?: () => void,
): Promise<boolean> {
  for (let attempt = 1; ; attempt += 1) {
    if (await deliverQueuedMessages(deps, projectId, target, onSignInSettled)) return true;
    if (attempt >= DELIVERY_ATTEMPTS) {
      deps.logger.warn("cloud_boot_launch.messages_owed", { launchId: deps.launchId, attempts: attempt });
      return false;
    }
    await sleep(DELIVERY_FIRST_DELAY_MS * 2 ** (attempt - 1));
  }
}
