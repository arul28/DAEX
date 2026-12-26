/**
 * DAEX Scouts (`bot` in code): where one `bots.call` goes.
 *
 * A scout's chat and memory live on its home only (CLAUDE.md, "Built for
 * remote machines"), so every call names that machine (`BotMachineTarget`)
 * and goes there and nowhere else:
 *
 * - `THIS_MACHINE_ID`, or this computer's own account machine key: the local
 *   brain.
 * - A saved connection (by its target id, or by the machine's account key):
 *   that machine's brain over `callMachineMethod`.
 * - A DAEX Cloud home (`cloudInstanceId` set) that is not connected: a send of
 *   plain text goes to the account's queue (the server keeps it and wakes the
 *   computer, which sends it); anything else wakes the computer and waits for
 *   it, then goes there. A cloud home is never "offline" (owner decision 5).
 *   A send that finds it moving to a new computer goes to that queue too.
 * - One of the person's own computers that does not answer: "<name> is
 *   offline", never a call somewhere else.
 *
 * A missing target, or one this computer knows nothing about, is an error
 * with a plain sentence. There is no fallback to the window's machine: the
 * window's project binding is not even an input here.
 */

import { CLOUD_BOT_COMPUTER_GONE_CODE, CLOUD_COMPUTER_MOVING_CODE } from "../../../../../account-directory/src/cloud/contract";
import { CLOUD_QUEUE_MESSAGE_ID_PATTERN, sendCarriesFiles } from "../../../shared/adeCloud/chatQueue";
import { BRAND } from "../../../shared/brand";
import { parseCodedErrorMessage } from "../../../shared/codedError";
import { AdeExpectedError } from "../../../shared/expectedError";
import { sameMachineKey } from "../../../shared/machineAddress";
import { THIS_MACHINE_ID } from "../../../shared/machineIdentity";
import { HEAVY_REMOTE_READ_TIMEOUT_MS, SLOW_LINK_LIGHT_REMOTE_READ_TIMEOUT_MS } from "../../../shared/readTimeoutPolicy";
import { parseSessionInputOrigin } from "../../../shared/sessionInputOrigin";
import { isPeerMissingMethodMessage } from "../../../shared/sentry/expectedFailure";
import { USER_ONLY_CONSENT_CARD_REFUSAL } from "../../../shared/types/macDesktop";
import { isBotId, type BotComputerGoneSend, type BotId, type BotLook, type BotMachineTarget, type BotQueuedSend, type BotsCallRequest } from "../../../shared/types/bots";
import { BOTS_CALL_NON_WAKING_METHODS, BOTS_CALL_READ_METHODS } from "../adeActions/actionPolicy";

/** Read-only and non-waking `bots.call` methods: never wake a resting DAEX Cloud scout. */
const BOT_NON_WAKING_METHODS = BOTS_CALL_NON_WAKING_METHODS;
const BOTS_CALL_READ_METHOD_SET: ReadonlySet<string> = new Set<string>(BOTS_CALL_READ_METHODS);

/** The brain's machine method (W2, `multiProjectRpcServer.ts`). */
export const BOTS_CALL_METHOD = "bots.call";
/** A plain chat made a scout, on the chat's machine (`botAdoptChat.ts`); the sync action has the same name. */
export const BOTS_ADOPT_CHAT_METHOD = "bots.adoptChat";

/** Heavier reads and session bootstrap on a scout's home (25 s). */
const BOTS_CALL_HEAVY_READ_METHODS: ReadonlySet<string> = new Set([
  "ensureSession",
  "getMemory",
  "searchMemoryArchive",
  "previewSystemPrompt",
  "chat.getTranscript",
  "chat.getEventHistory",
  "chat.getEventHistoryPage",
  "chat.listOutputs",
  "chat.modelCatalog",
  "chat.getImageDataUrl",
  "chat.readProof",
]);

/** Writes/maintenance that may transfer files or flush account copies (60 s). */
const BOTS_CALL_HEAVY_WRITE_METHODS: ReadonlySet<string> = new Set([
  "refreshContext",
  "adoptAccountCopy",
  "flushAccountCopy",
]);

export const BOTS_CALL_WRITE_TIMEOUT_MS = 45_000;
export const BOTS_CALL_HEAVY_WRITE_TIMEOUT_MS = 60_000;
/** Large base64 attachment saves scale by encoded size (16 KB/s slow uplink), matching `REMOTE_ATTACHMENT_MAX_TIMEOUT_MS`. */
export const BOTS_CALL_ATTACHMENT_MAX_TIMEOUT_MS = 10 * 60_000;
/** `tidyMemory` runs a 90 s consolidation helper prompt on the brain; sit above it monotonically. */
export const BOTS_CALL_TIDY_MEMORY_TIMEOUT_MS = 120_000;
/** Starting a new DAEX Cloud scout provisions and boots a cloud VM. */
export const BOTS_CALL_START_SCOUT_TIMEOUT_MS = 12 * 60_000;

/**
 * Bounded per-method RPC timeout for `bots.call`.
 * Without an explicit timeout, `RuntimeRpcClient` falls back to its 600 s
 * default — leaving a scout stuck on "Opening…" for 5–21 minutes when its
 * home Mac is under heavy CPU/memory load.
 */
export function botsCallRpcTimeoutMs(method: string, args?: unknown): number {
  if (method === "chat.startScout") return BOTS_CALL_START_SCOUT_TIMEOUT_MS;
  if (method === "tidyMemory") return BOTS_CALL_TIDY_MEMORY_TIMEOUT_MS;
  if (method === "chat.saveTempAttachment") {
    const { base64, data } = (args && typeof args === "object" ? args : {}) as { base64?: unknown; data?: unknown };
    const encoded = typeof base64 === "string" ? base64.length : typeof data === "string" ? data.length : 0;
    return Math.min(BOTS_CALL_ATTACHMENT_MAX_TIMEOUT_MS, BOTS_CALL_HEAVY_WRITE_TIMEOUT_MS + Math.ceil(encoded / 16));
  }
  if (BOTS_CALL_HEAVY_READ_METHODS.has(method)) return HEAVY_REMOTE_READ_TIMEOUT_MS;
  if (BOTS_CALL_READ_METHOD_SET.has(method) || method === "chat.heldStart") return SLOW_LINK_LIGHT_REMOTE_READ_TIMEOUT_MS;
  if (BOTS_CALL_HEAVY_WRITE_METHODS.has(method)) return BOTS_CALL_HEAVY_WRITE_TIMEOUT_MS;
  return BOTS_CALL_WRITE_TIMEOUT_MS;
}

export type BotCallRpcOptions = { timeoutMs?: number };

/** What the account queue answered for one send (`CloudChatSendAnswer`, cut down). */
export type BotQueueAnswer =
  | { state: "sent"; messageId: string; wake: { state: BotQueuedSend["wake"]["state"]; launchId?: string | null } }
  | { state: "refused"; code: string | null; message: string }
  | { state: "unsupported" };

export type BotCallRouterDeps = {
  /** This computer's account machine key, or null before it has one. */
  localMachineKey: () => string | null;
  /** The local brain's `bots.call`, or null when this desktop has no brain. */
  callLocal: ((params: Record<string, unknown>, options?: BotCallRpcOptions) => Promise<unknown>) | null;
  /** The saved connection for a target id or an account machine key, or null. */
  savedTargetId: (machineId: string) => string | null;
  /** A saved connection's display name (never a cloud instance id). */
  targetName: (targetId: string) => string | null;
  isConnected: (targetId: string) => boolean;
  /** Connects (waking a resting DAEX Cloud computer) and resolves once connected; throws otherwise. */
  connect: (targetId: string) => Promise<void>;
  callRemote: (targetId: string, params: Record<string, unknown>, options?: BotCallRpcOptions) => Promise<unknown>;
  /** The account machine key a saved connection reaches, or null. */
  machineKeyOf: (targetId: string) => string | null;
  /**
   * Pairs this computer with an account machine it never saved (waking a
   * resting cloud computer first) and answers the new target id, or null when
   * that is not possible. Unset until the machine connector is up.
   */
  pairMachineKey?: (() => ((machineKey: string) => Promise<string | null>) | null) | null;
  /**
   * The account queue's send for a cloud chat (`POST /cloud/chats/:m/:c/messages`).
   * Unset until the DAEX Cloud handlers are up (or signed out).
   */
  queueCloudSend?: (() => ((args: { machineKey: string; chatId: string; messageId: string; text: string }) => Promise<BotQueueAnswer>) | null) | null;
  newMessageId: () => string;
  /** Another machine method on the local brain (`bots.adoptChat`); absent where there is no local brain. */
  callLocalMethod?: ((method: string, params: Record<string, unknown>, options?: BotCallRpcOptions) => Promise<unknown>) | null;
  /** Another machine method on a saved machine's brain; absent: only `bots.call` reaches it. */
  callRemoteMethod?: ((targetId: string, method: string, params: Record<string, unknown>, options?: BotCallRpcOptions) => Promise<unknown>) | null;
};

/** `window.ade.bots.adoptChat`'s request: the chat's machine, the chat, the new scout's name and look. */
export type BotAdoptChatRequest = { target: BotMachineTarget; sessionId: string; name: string; look?: BotLook | null };

function readAdoptChatRequest(raw: unknown): { target: Partial<BotMachineTarget>; params: Record<string, unknown> } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) refuse(`Pick the chat to make a ${BRAND.BOT_NOUN}.`);
  const record = raw as Record<string, unknown>;
  const sessionId = typeof record.sessionId === "string" ? record.sessionId.trim() : "";
  const name = typeof record.name === "string" ? record.name.trim() : "";
  if (!sessionId) refuse(`Pick the chat to make a ${BRAND.BOT_NOUN}.`);
  if (!name) refuse(`A ${BRAND.BOT_NOUN} needs a name.`);
  const target = (record.target && typeof record.target === "object" ? record.target : {}) as Partial<BotMachineTarget>;
  const look = record.look && typeof record.look === "object" ? record.look : null;
  return { target, params: { sessionId, name, ...(look ? { look } : {}) } };
}

// Browser-safe (the hosted web client runs this router too): no import from `main/services/shared`.
function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const METHOD_PATTERN = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)?$/;

function refuse(message: string): never {
  throw new AdeExpectedError(message, "user");
}

/** The request as sent on the wire, or a plain refusal. */
export function readBotsCallRequest(raw: unknown): BotsCallRequest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) refuse(`That isn't a call to a ${BRAND.BOT_NOUN}.`);
  const { botId, method, args } = raw as Record<string, unknown>;
  if (!isBotId(botId)) refuse(`That isn't a ${BRAND.BOT_NOUN}'s id.`);
  if (typeof method !== "string" || method.length > 96 || !METHOD_PATTERN.test(method)) {
    refuse(`That isn't something a ${BRAND.BOT_NOUN} can be asked to do.`);
  }
  return { botId, method: method as BotsCallRequest["method"], ...(args !== undefined ? { args } : {}) };
}

/**
 * A `chat.send` the account queue can carry: the scout's chat and plain text,
 * nothing else. With `moving` no computer can take the send as it is, so the
 * message box's own extras (what the bubble shows, the effort, empty file
 * lists) stay behind, as in any cloud chat; one with files is still refused.
 */
function queueableSend(req: BotsCallRequest, moving = false): { chatId: string; text: string; messageId: string | null } | null {
  if (req.method !== "chat.send") return null;
  const args = req.args;
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const { sessionId, text, clientSendId, ...rest } = args as Record<string, unknown>;
  if (typeof sessionId !== "string" || !sessionId.trim() || typeof text !== "string" || !text.trim()) return null;
  // Attachments, a model change or any other option needs the computer itself.
  if (moving ? sendCarriesFiles(rest) : Object.values(rest).some((value) => value !== undefined && value !== null)) return null;
  // The send's own id: the window's bubble and the queue's row are one message, and a retry never sends it twice.
  const messageId = typeof clientSendId === "string" && CLOUD_QUEUE_MESSAGE_ID_PATTERN.test(clientSendId) ? clientSendId : null;
  return { chatId: sessionId.trim(), text, messageId };
}

/**
 * `computerView` for a DAEX Cloud home this computer is not connected to: the
 * computer rests (or another device holds it awake), and either way this read
 * must not wake it. Nothing is open on a resting computer, so `screen` is null.
 */
export function restingComputerView(botId: BotId): {
  botId: BotId;
  sessionId: null;
  laneId: null;
  toolUse: null;
  screen: null;
  resting: true;
} {
  return { botId, sessionId: null, laneId: null, toolUse: null, screen: null, resting: true };
}

function olderBrainError(where: string): AdeExpectedError {
  return new AdeExpectedError(
    `${BRAND.NAME} on ${where} is too old for ${BRAND.BOTS_NAME}. Update it, then try again.`,
    "environment",
  );
}

/**
 * Every call through this router is the person's own (the desktop window or
 * the hosted web client), and a home on this build lets the person answer a
 * card only they may answer. A home that still refuses one predates that
 * (`bots.call` refused every caller there), so the agent-facing "only the
 * user can answer it" would be wrong here: say to update it instead.
 */
function olderBrainCardError(where: string, cause: unknown): AdeExpectedError {
  return new AdeExpectedError(
    `${BRAND.NAME} on ${where} is too old to take your answer to this card. Update it, then answer again.`,
    "environment",
    { cause },
  );
}

/**
 * The window's stamp (`SessionInputOrigin`) on a message. Only this router
 * knows if the Scout's home is this computer, so it says so. A Scout on
 * another computer gets no stamp: the person is not at that screen.
 */
function withOrigin(req: BotsCallRequest, here: boolean): BotsCallRequest {
  const args = req.args;
  if (!args || typeof args !== "object" || Array.isArray(args) || !("inputOrigin" in args)) return req;
  const { inputOrigin, ...rest } = args as Record<string, unknown>;
  const origin = here ? parseSessionInputOrigin(inputOrigin) : null;
  return { ...req, args: origin ? { ...rest, inputOrigin: { ...origin, local: true } } : rest };
}

export function createBotCallRouter(deps: BotCallRouterDeps) {
  const callOn = async (where: string, run: () => Promise<unknown>): Promise<unknown> => {
    try {
      return await run();
    } catch (error) {
      const message = getErrorMessage(error);
      if (isPeerMissingMethodMessage(message)) throw olderBrainError(where);
      if (message.includes(USER_ONLY_CONSENT_CARD_REFUSAL)) throw olderBrainCardError(where, error);
      throw error;
    }
  };

  const callRemoteTarget = async (
    targetId: string,
    params: Record<string, unknown>,
    cloud: boolean,
    rpcOptions: BotCallRpcOptions,
  ): Promise<unknown> => {
    const name = deps.targetName(targetId) || (cloud ? `your ${BRAND.CLOUD_NAME} computer` : "that computer");
    const wasConnected = deps.isConnected(targetId);
    if (!wasConnected && cloud) {
      // Wakes it and waits: a cloud home answers, it is never "offline".
      await deps.connect(targetId);
    }
    try {
      return await callOn(name, () => deps.callRemote(targetId, params, rpcOptions));
    } catch (error) {
      // The machine itself did not answer (as opposed to its brain refusing
      // the call): one of the person's own computers is off.
      if (!cloud && !wasConnected && !deps.isConnected(targetId) && !(error instanceof AdeExpectedError && error.adeExpected === "environment")) {
        throw new AdeExpectedError(
          `${name} is offline. This ${BRAND.BOT_NOUN} lives there, so it answers once that computer is back.`,
          "environment",
          { cause: error },
        );
      }
      throw error;
    }
  };

  const queueSend = async (
    machineKey: string,
    send: { chatId: string; text: string; messageId: string | null },
  ): Promise<BotQueuedSend | BotComputerGoneSend | null> => {
    const queue = deps.queueCloudSend?.() ?? null;
    if (!queue) return null;
    const answer = await queue({ machineKey, chatId: send.chatId, messageId: send.messageId ?? deps.newMessageId(), text: send.text });
    if (answer.state === "unsupported") return null;
    if (answer.state === "refused") {
      if (answer.code === CLOUD_BOT_COMPUTER_GONE_CODE) return { queued: false, computerGone: true };
      // The code tells the web's kept messages a refusal for good from "try again".
      throw Object.assign(new AdeExpectedError(answer.message, "user"), { code: answer.code });
    }
    return { queued: true, messageId: answer.messageId, wake: { state: answer.wake.state, launchId: answer.wake.launchId ?? null } };
  };

  /**
   * One call to a cloud home. One that is moving to a new computer took
   * nothing: the account's queue holds the words, and the new one sends them.
   */
  const callCloudTarget = async (
    targetId: string,
    machineKey: string | null,
    req: BotsCallRequest,
    rpcOptions: BotCallRpcOptions,
  ): Promise<unknown> => {
    try {
      return await callRemoteTarget(targetId, req as unknown as Record<string, unknown>, true, rpcOptions);
    } catch (error) {
      const send = parseCodedErrorMessage(error).code === CLOUD_COMPUTER_MOVING_CODE ? queueableSend(req, true) : null;
      const queued = send && machineKey ? await queueSend(machineKey, send) : null;
      if (queued) return queued;
      throw error;
    }
  };

  return {
    /**
     * A plain chat made a scout on the machine the chat lives on, never
     * another (the chat's history is there). A DAEX Cloud computer is refused
     * here without waking it: a cloud scout gets its own computer.
     */
    async adoptChat(rawRequest: unknown): Promise<{ botId: BotId; sessionId: string }> {
      const { target, params } = readAdoptChatRequest(rawRequest);
      const machineId = typeof target.machineId === "string" ? target.machineId.trim() : "";
      if (!machineId) refuse(`${BRAND.NAME} doesn't know which computer this chat is on, so it made no ${BRAND.BOT_NOUN}.`);
      if (typeof target.cloudInstanceId === "string" && target.cloudInstanceId.trim()) {
        refuse(`A chat on a ${BRAND.CLOUD_NAME} computer can't become a ${BRAND.BOT_NOUN}. Make a new ${BRAND.BOT_NOUN} instead; it gets a computer of its own.`);
      }
      const answer = await (async (): Promise<unknown> => {
        if (machineId === THIS_MACHINE_ID || sameMachineKey(deps.localMachineKey(), machineId)) {
          const callLocal = deps.callLocalMethod;
          if (!callLocal) {
            throw new AdeExpectedError(`${BRAND.NAME}'s background service isn't running on this computer, so it can't make this chat a ${BRAND.BOT_NOUN} right now.`, "environment");
          }
          return await callOn("this computer", () => callLocal(BOTS_ADOPT_CHAT_METHOD, params, { timeoutMs: BOTS_CALL_WRITE_TIMEOUT_MS }));
        }
        const targetId = deps.savedTargetId(machineId);
        const callRemote = deps.callRemoteMethod;
        if (!targetId || !callRemote) {
          return refuse(`${BRAND.NAME} on this computer isn't connected to the computer this chat is on. Connect to it from Machines, then try again.`);
        }
        const name = deps.targetName(targetId) || "That computer";
        if (!deps.isConnected(targetId)) refuse(`${name} is offline. Make this chat a ${BRAND.BOT_NOUN} once that computer is back.`);
        return await callOn(name, () => callRemote(targetId, BOTS_ADOPT_CHAT_METHOD, params, { timeoutMs: BOTS_CALL_WRITE_TIMEOUT_MS }));
      })();
      const record = answer && typeof answer === "object" ? answer as Record<string, unknown> : {};
      if (!isBotId(record.botId)) throw new Error(`The computer didn't say which ${BRAND.BOT_NOUN} it made.`);
      return { botId: record.botId, sessionId: typeof record.sessionId === "string" ? record.sessionId : "" };
    },
    /**
     * Sends one call to the scout's home and answers what it answered (or a
     * `BotQueuedSend` for a send the account queue carries).
     */
    async call(rawRequest: unknown, rawTarget: unknown): Promise<unknown> {
      const asked = readBotsCallRequest(rawRequest);
      const target = (rawTarget && typeof rawTarget === "object" ? rawTarget : {}) as Partial<BotMachineTarget>;
      const machineId = typeof target.machineId === "string" ? target.machineId.trim() : "";
      if (!machineId) {
        refuse(`${BRAND.NAME} doesn't know which computer this ${BRAND.BOT_NOUN} lives on, so it sent nothing. Choose its home in its settings.`);
      }
      const cloud = typeof target.cloudInstanceId === "string" && target.cloudInstanceId.trim().length > 0;
      const here = machineId === THIS_MACHINE_ID || sameMachineKey(deps.localMachineKey(), machineId);
      const req = withOrigin(asked, here);
      const params = req as unknown as Record<string, unknown>;
      const rpcOptions: BotCallRpcOptions = { timeoutMs: botsCallRpcTimeoutMs(req.method, req.args) };

      if (here) {
        const callLocal = deps.callLocal;
        if (!callLocal) {
          throw new AdeExpectedError(
            `${BRAND.NAME}'s background service isn't running on this computer, so this ${BRAND.BOT_NOUN} can't answer here right now.`,
            "environment",
          );
        }
        return await callOn("this computer", () => callLocal(params, rpcOptions));
      }

      let targetId = deps.savedTargetId(machineId);
      // What a resting DAEX Cloud scout has open is nothing: a computer's
      // screens stop with its brain, so the answer never wakes it to say so.
      if (cloud && req.method === "computerView" && (!targetId || !deps.isConnected(targetId))) {
        return restingComputerView(req.botId);
      }
      // Reads and non-waking actions on a resting/disconnected cloud scout must
      // never wake its computer or trigger a waking account pairing.
      if (cloud && BOT_NON_WAKING_METHODS.has(req.method) && (!targetId || !deps.isConnected(targetId))) {
        const name = (targetId ? deps.targetName(targetId) : null) || `your ${BRAND.CLOUD_NAME} computer`;
        throw new AdeExpectedError(
          `${name} is asleep. Send a message or wake it to reach this ${BRAND.BOT_NOUN} live.`,
          "environment",
        );
      }
      if (targetId) {
        if (cloud && !deps.isConnected(targetId)) {
          const send = queueableSend(req);
          const machineKey = deps.machineKeyOf(targetId);
          if (send && machineKey) {
            const queued = await queueSend(machineKey, send);
            if (queued) return queued;
          }
        }
        return cloud
          ? await callCloudTarget(targetId, deps.machineKeyOf(targetId), req, rpcOptions)
          : await callRemoteTarget(targetId, params, false, rpcOptions);
      }

      if (!cloud) {
        refuse(`${BRAND.NAME} on this computer isn't connected to the computer this ${BRAND.BOT_NOUN} lives on. Connect to it from Machines, then try again.`);
      }
      // A DAEX Cloud home this computer never saved: `machineId` is its account key.
      const send = queueableSend(req);
      if (send) {
        const queued = await queueSend(machineId, send);
        if (queued) return queued;
      }
      const pair = deps.pairMachineKey?.() ?? null;
      targetId = pair ? await pair(machineId) : null;
      if (!targetId) {
        throw new AdeExpectedError(
          `${BRAND.NAME} couldn't reach this ${BRAND.BOT_NOUN}'s ${BRAND.CLOUD_NAME} computer just now. Try again in a minute.`,
          "environment",
        );
      }
      return await callCloudTarget(targetId, machineId, req, rpcOptions);
    },
  };
}

export type BotCallRouter = ReturnType<typeof createBotCallRouter>;
