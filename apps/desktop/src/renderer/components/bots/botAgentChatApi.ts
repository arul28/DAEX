import type {
  AgentChatEventEnvelope,
  OpenProjectBinding,
  AgentChatEventHistoryPage,
  AgentChatEventHistorySnapshot,
  AgentChatInterruptArgs,
  AgentChatInterruptResult,
  AgentChatListScheduledWorkArgs,
  AgentChatContextUsage,
  AgentChatContinueUsageLimitOnAlternateResult,
  AgentChatContinuityRecoveryResult,
  AgentChatModelCatalog,
  AgentChatReactToMessageArgs,
  AgentChatReactToMessageResult,
  AgentChatRecoverContinuityArgs,
  AgentChatResolveUnprocessedMessageArgs,
  AgentChatResolveUnprocessedMessageResult,
  AgentChatScheduledWorkItem,
  AgentChatRespondToInputArgs,
  AgentChatResumeUsageLimitNowResult,
  AgentChatSession,
  AgentChatSessionSummary,
  AgentChatSteerResult,
  PendingInputRequest,
} from "../../../shared/types";
import { CLOUD_COMPUTER_MOVING_CODE } from "../../../../../account-directory/src/cloud/contract";
import type { ChatEventWait } from "../../../shared/chatEventWait";
import type { AgentChatFallbackChainView } from "../../../shared/chatFallbackChain";
import { BRAND } from "../../../shared/brand";
import { cloudSizeFieldsOf, cloudSizeOfFields } from "../../../shared/cloudTiers";
import { THIS_MACHINE_ID } from "../../../shared/machineIdentity";
import { machineScopePin } from "../../../shared/machineScope";
import { BOT_ASK_MAX_TEXT_CHARS, isBotComputerGoneSend, isBotQueuedSend, type BotChatPushPayload, type BotId, type BotMachineTarget, type BotQueuedSend, type BotsCallMethod } from "../../../shared/types/bots";
import type { MachineBoundAgentChatApi, RefusedSend } from "../chat/agentChatApi";
import { CONSERVATIVE_ATTACHMENT_STAGING_MODE } from "../chat/chatAttachmentStaging";
import { boundChatRefusal, boundChatRefusals, type PartialAgentChatApi } from "../chat/boundAgentChatApi";
import { cloudQueuedBubbleMessageId, cloudQueuedBubbleMetadata } from "../chat/CloudQueuedMessages";
import { createEventCursor, personalEnvelopeFromPayload } from "../personalChats/personalAgentChatApi";
import { assertSendTaken } from "../../../shared/chatQueueFull";
import { savedChatHistoryPage, savedChatSnapshot } from "../../state/cloudSavedChats";
import { botsSnapshot, forgetBotSendQueued, isBotSendQueued, noteBotSendQueued, refreshBots, subscribeBots, writeBotPart } from "../../state/botsStore";
import { noteAdeCloudQueuedSend, refreshAdeCloudChatQueue, rememberAdeCloudChatAddress } from "../../state/adeCloudChatQueue";
import { FINAL_QUEUE_REFUSAL_CODES, newClientSendId, queuedMessageOpen, sendCarriesFiles } from "../../../shared/adeCloud/chatQueue";
import { parseCodedErrorMessage } from "../../../shared/codedError";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";
import { accountScope, onAccountScope } from "../../state/accountScopedStorage";
import { askBeforeLeaving } from "../../lib/askBeforeLeaving";
import { isWebClientMode } from "../../lib/webClientMode";
import { parseCtoCopyTailEnvelopes } from "../../../shared/ctoTailParser";
import type { AutomationWebhookListEntry, PersonalChatStreamEventsResult } from "../../../shared/types";
import type { CtoHomeBridge } from "../cto/ctoHomeBridge";

/**
 * `window.ade.agentChat`, re-pointed at one scout's never-ending chat on its
 * home (`window.ade.bots.call(req, target)`). The one place a scout's chat
 * calls are translated:
 *
 * - Every call names the scout's home (`target`), never the project tab's
 *   machine; the pin a pane passes is ignored. The home brain lands every
 *   `chat.*` call on the scout's own chat, whatever session id it carries.
 * - Live events: a project's CTO scout's chat lives in that project's
 *   runtime on its home, so they come from that runtime's own pushed chat
 *   stream (`agentChat.onEvent` with the home's project pin). A scout in its
 *   home's scouts space gets its chat's events pushed from its home
 *   (`window.ade.bots.onChatEvent`, the home's `bots.subscribeChatEvents`);
 *   a push that drops is tried again and reads only the events it missed.
 *   Only a home whose DAEX is older than that push has its event buffer
 *   (`chat.streamEvents`) read instead, backed off: at most every 2 s, only
 *   while it works or worked in the last 30 s, woken by its `status` event, a
 *   send from here, or the window showing again.
 * - A DAEX Cloud home that rests is read from the account (its saved chat)
 *   and never called: reading never wakes it. A send goes through the
 *   account's queue (the desktop router answers `BotQueuedSend`) and shows as
 *   it does in any cloud chat. A cloud scout whose computer is not made yet gets its first
 *   message through this computer's brain (`chat.startScout`), which keeps
 *   it and starts the computer.
 */

export type BotChatHome = {
  /** Where calls go; null while nothing can be sent there yet. */
  target: BotMachineTarget | null;
  /** A DAEX Cloud home whose computer is not connected: read from the account. */
  resting: boolean;
  /** The cloud home's account machine key (its saved chat's address). */
  machineKey: string | null;
  /** The scout's chat id as its status row last said (the saved chat's id). */
  sessionId: string | null;
  /** While resting: the chat as the page names it (its model is the scout's brain), so the pane can send. */
  restingSummary?: AgentChatSessionSummary | null;
  /**
   * The home's binding for the scout's project when its chat runs in that
   * project's runtime there (a project's CTO scout): live events come from
   * that runtime's pushed chat stream instead of a read of the home.
   */
  projectPin?: OpenProjectBinding | null;
  /** The home's answer that opens the chat, while it is out: the page shows the chat meanwhile, and a send waits for it. */
  opening?: () => Promise<void> | null;
};

/** No read of a scout's event buffer comes sooner than this after the last. */
const BOT_EVENT_READ_GAP_MS = 2_000;
/** Reads go on this long after the last sign of a turn (an event, a send, `working`). */
const BOT_EVENT_ACTIVE_WINDOW_MS = 30_000;

/**
 * The fallback reader of a scout's event buffer (`chat.streamEvents`) for a
 * scout with no pushed chat stream: one reader for every subscriber, reading
 * only while a pane listens, the window shows, and a turn runs or ran in the
 * last 30 s (the scout's `status` says it works, or an event or a send was
 * seen), never sooner than 2 s after the last read. Idle, it reads nothing
 * until the scout's `status` says it started working or a send goes from here.
 */
function createBotEventDrain(
  botId: BotId,
  streamEvents: (cursor: number) => Promise<PersonalChatStreamEventsResult>,
  /** Some events may be missing: the panes read the history again. */
  onMissed: () => void,
): { subscribe: (listener: (event: AgentChatEventEnvelope) => void) => () => void; noteActive: () => void } {
  const listeners = new Set<(event: AgentChatEventEnvelope) => void>();
  const cursor = createEventCursor();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let reading = false;
  let lastReadAt = 0;
  let lastActiveAt = 0;
  let working = false;
  let stopStatus: (() => void) | null = null;
  const hidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";
  const statusWorking = () => botsSnapshot().byId.get(botId)?.status?.working === true;
  const active = () => working || Date.now() - lastActiveAt < BOT_EVENT_ACTIVE_WINDOW_MS;
  const schedule = () => {
    if (timer != null || reading || !listeners.size || hidden() || !active()) return;
    const wait = Math.max(0, lastReadAt + BOT_EVENT_READ_GAP_MS - Date.now());
    timer = setTimeout(() => void read(), wait);
  };
  const read = async () => {
    timer = null;
    if (reading || !listeners.size || hidden()) return;
    // A timer may fire a hair early: never read sooner than the gap.
    const early = lastReadAt + BOT_EVENT_READ_GAP_MS - Date.now();
    if (lastReadAt && early > 0) {
      timer = setTimeout(() => void read(), early);
      return;
    }
    reading = true;
    lastReadAt = Date.now();
    try {
      const { events, missed } = cursor.take(await streamEvents(cursor.at()));
      // After a restart of its home the next read brings the new count's events.
      if (events.length || missed) lastActiveAt = Date.now();
      for (const entry of events) {
        const envelope = personalEnvelopeFromPayload((entry.payload ?? {}) as Record<string, unknown>);
        if (!envelope) continue;
        for (const listener of [...listeners]) {
          try { listener(envelope); } catch { /* a listener's failure is its own */ }
        }
      }
      if (missed) onMissed();
    } catch {
      // Transient: the next read retries while the turn is active. The pane's own recovery re-reads history.
    } finally {
      reading = false;
      schedule();
    }
  };
  const onVisibility = () => {
    // Showing again: catch up once from where it stopped, then go on only if active.
    if (!hidden() && listeners.size && timer == null && !reading) {
      timer = setTimeout(() => void read(), Math.max(0, lastReadAt + BOT_EVENT_READ_GAP_MS - Date.now()));
    }
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) {
        working = statusWorking();
        // The scout's status rides the scouts stream (no poll): "started working" wakes the reader.
        stopStatus = subscribeBots(() => {
          const next = statusWorking();
          if (next === working) return;
          working = next;
          lastActiveAt = Date.now();
          schedule();
        });
        if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
        // One catch-up read on open; more only while a turn is active.
        if (timer == null && !reading) void read();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size) return;
        stopStatus?.();
        stopStatus = null;
        if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
        if (timer != null) {
          clearTimeout(timer);
          timer = null;
        }
      };
    },
    noteActive() {
      lastActiveAt = Date.now();
      schedule();
    },
  };
}

/** A push that is not live is tried again after this, doubling up to the cap. */
const BOT_PUSH_RETRY_FIRST_MS = 2_000;
const BOT_PUSH_RETRY_MAX_MS = 30_000;
/** Pages of the scout's buffer a push reads at most to catch up when it goes live. */
const BOT_PUSH_CATCH_UP_PAGES = 5;

/**
 * One push of the scout's chat events from its home for every listener on the
 * page (`window.ade.bots.onChatEvent`).
 *
 * - The backed-off buffer read (`drain`) runs only where there is no push to
 *   have: a home whose DAEX is older than the push (`older_home`).
 * - A push that ends (the connection dropped) or cannot start now (the home is
 *   off, a call failed) is tried again, from 2 s doubling to 30 s.
 * - Each time it goes live it reads the scout's buffer past its last cursor
 *   (`chat.streamEvents`, a few pages at most; the whole buffer on a first
 *   open or after the home restarted, as the buffer read did) before it
 *   passes on the events held meanwhile, in order and once.
 */
function createBotChatPush(
  botId: BotId,
  target: () => BotMachineTarget | null,
  drain: { subscribe: (listener: (event: AgentChatEventEnvelope) => void) => () => void },
  streamEvents: (cursor: number) => Promise<PersonalChatStreamEventsResult>,
  /** As the drain's. */
  onMissed: () => void,
): { subscribe: (listener: (event: AgentChatEventEnvelope) => void) => () => void } {
  const listeners = new Set<(event: AgentChatEventEnvelope) => void>();
  let stopPush: (() => void) | null = null;
  let stopDrain: (() => void) | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryMs = BOT_PUSH_RETRY_FIRST_MS;
  // Where this page is in the home's buffer: null until the first push's mark.
  let cursor: number | null = null;
  let epoch: string | null = null;
  // Going live: pushed events wait here while the buffer past the cursor is read.
  let held: BotChatPushPayload[] | null = null;
  // Bumped on every start and stop: a late answer of an old push does nothing.
  let generation = 0;

  const fanout = (envelope: AgentChatEventEnvelope) => {
    for (const listener of [...listeners]) {
      try { listener(envelope); } catch { /* a listener's failure is its own */ }
    }
  };
  const deliver = (next: number, envelope: Record<string, unknown> | null) => {
    if (cursor != null && next <= cursor) return;
    cursor = next;
    const parsed = envelope ? personalEnvelopeFromPayload(envelope) : null;
    if (parsed) fanout(parsed);
  };
  const take = (payload: BotChatPushPayload) => {
    if (held) {
      held.push(payload);
      return;
    }
    if (typeof payload.cursor !== "number") return;
    if (payload.epoch !== epoch) {
      // The first mark, or a home that restarted: start from here.
      epoch = payload.epoch;
      cursor = null;
    }
    deliver(payload.cursor, payload.envelope);
  };
  const catchUp = async (run: number) => {
    // The stream's mark comes first: its epoch says which buffer the cursor is in.
    const mark = held?.[0];
    if (mark && typeof mark.cursor === "number") {
      if (mark.epoch !== epoch) {
        // A first open, or a home that restarted: everything in its buffer is new here.
        epoch = mark.epoch;
        cursor = null;
      }
      try {
        let at = cursor ?? 0;
        for (let page = 0; page < BOT_PUSH_CATCH_UP_PAGES; page += 1) {
          const result = await streamEvents(at);
          if (run !== generation) return;
          if (result.eventEpoch && result.eventEpoch !== epoch) break;
          for (const entry of result.events ?? []) deliver(entry.id, (entry.payload ?? null) as Record<string, unknown> | null);
          at = Math.max(at, result.nextCursor ?? at);
          if (!result.hasMore) break;
        }
      } catch {
        // The gap stays unread; the pane's own history read covers it.
        if (run === generation) onMissed();
      }
      if (run !== generation) return;
    }
    const queued = held ?? [];
    held = null;
    for (const payload of queued) take(payload);
  };
  const startDrain = () => {
    if (!stopDrain && listeners.size) stopDrain = drain.subscribe(fanout);
  };
  const retryLater = () => {
    if (retryTimer != null || !listeners.size) return;
    const wait = retryMs;
    retryMs = Math.min(retryMs * 2, BOT_PUSH_RETRY_MAX_MS);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (listeners.size && !stopPush && !stopDrain) start();
    }, wait);
  };
  const start = () => {
    const home = target();
    if (!home) return;
    const run = ++generation;
    stopPush = window.ade.bots.onChatEvent(botId, home, (payload) => {
      if (run === generation) take(payload);
    }, (state, reason) => {
      if (run !== generation) return;
      if (state === "live") {
        retryMs = BOT_PUSH_RETRY_FIRST_MS;
        // Read what the buffer holds past this page's cursor (all of it on a
        // first open, as the buffer read did) before the events that wait.
        // The mark and anything since are flushed to `held` right after this.
        held = [];
        queueMicrotask(() => void catchUp(run));
        return;
      }
      stopPush = null;
      held = null;
      if (state === "unsupported" && reason === "older_home") startDrain();
      else retryLater();
    });
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) start();
      return () => {
        listeners.delete(listener);
        if (listeners.size) return;
        generation += 1;
        stopPush?.();
        stopPush = null;
        stopDrain?.();
        stopDrain = null;
        if (retryTimer != null) clearTimeout(retryTimer);
        retryTimer = null;
        retryMs = BOT_PUSH_RETRY_FIRST_MS;
        // A page opened again reads its history itself: nothing to catch up from here.
        cursor = null;
        epoch = null;
        held = null;
      };
    },
  };
}

/** How long a message the account's queue delivered still shows (the queue's own row hold) while the saved copy may lack it. */
const HELD_DELIVERED_SHOW_MS = 10 * 60_000;

/**
 * The first messages this window showed as it sent them, by scout (the words
 * the brain keeps, and the bubble shown). A history read gives that same
 * bubble back for the brain's kept copy (its time and send id), so the pane
 * merges them into one message instead of showing it twice.
 */
/** `taken`: the brain answered that it has it, so it is no longer there only once it was sent on or refused. */
const shownHeldStarts = new Map<BotId, Array<{ text: string; at: number; envelope: AgentChatEventEnvelope; taken?: boolean }>>();
/** Open pages a message handed on reaches by itself (a connected scout's chat; in DAEX Web also the account's queue), so its waiting bubble goes. */
const handedOnListeners = new Map<BotId, Set<(messageIds: string[]) => void>>();
/** Hosted web client (no local computer): start messages held in memory + tab-scoped sessionStorage while the scout's cloud computer boots. */
type WebPendingStartEntry = { text: string; at: string; clientSendId: string; paneSessionId: string; envelope: AgentChatEventEnvelope };
const webPendingStarts = new Map<BotId, WebPendingStartEntry[]>();
const WEB_PENDING_STORAGE_KEY = "daex.webPendingBotStarts.v1";
const WEB_PENDING_MAX_AGE_MS = 60 * 60_000;
const WEB_PENDING_MAX_PER_BOT = 20;
const WEB_RETRY_MS = 60_000;
const WAITED_AN_HOUR = `${BRAND.NAME} couldn't deliver this message within an hour.`;

/** Kept messages that will not be sent, each with why, until the person puts the words back or drops them. The brain keeps the desktop's; this tab keeps the web's. */
const refusedSends = new Map<BotId, RefusedSend[]>();
const refusedListeners = new Set<(botId: BotId, fresh: string[]) => void>();
const NONE_REFUSED: RefusedSend[] = [];
/** Scouts whose brain held or refused a message at the last look: only those are looked at again. */
const brainKeeps = new Set<BotId>();

function setRefusedSends(botId: BotId, next: RefusedSend[]): void {
  const before = refusedSends.get(botId) ?? NONE_REFUSED;
  if (JSON.stringify(before) === JSON.stringify(next)) return;
  if (next.length) refusedSends.set(botId, next);
  else refusedSends.delete(botId);
  const fresh = next.map((entry) => entry.messageId).filter((id) => !before.some((entry) => entry.messageId === id));
  for (const listener of [...refusedListeners]) listener(botId, fresh);
}

/** `sentAs`: the id its chat shows it with once it is sent. */
type BrainHeld = { text: string; at: string; clientSendId?: unknown; sentAs?: unknown };

/** What this computer's brain keeps for a scout (`chat.heldStart`); an older one names no refusals. */
async function readBrainHeld(botId: BotId): Promise<BrainHeld[]> {
  const answer = await window.ade.bots.call<{ held?: unknown; refused?: unknown } | null>({ botId, method: "chat.heldStart" }, { machineId: THIS_MACHINE_ID });
  const rows = (value: unknown) => (Array.isArray(value) ? value : []).filter((entry): entry is BrainHeld & { id?: unknown; reason?: unknown } =>
    typeof entry?.text === "string" && typeof entry.at === "string");
  const held = rows(answer?.held);
  const refused = rows(answer?.refused).map((entry) => ({ messageId: String(entry.id), text: entry.text, error: typeof entry.reason === "string" ? entry.reason : null }));
  if (held.length || refused.length) brainKeeps.add(botId);
  else brainKeeps.delete(botId);
  setRefusedSends(botId, refused);
  const pages = handedOnListeners.get(botId);
  const shown = shownHeldStarts.get(botId) ?? [];
  const handedOn = shown.filter((each) => each.taken && !held.some((entry) =>
    entry.clientSendId ? entry.clientSendId === heldBubbleId(each.envelope) : entry.text === each.text));
  if (pages?.size && handedOn.length) {
    shownHeldStarts.set(botId, shown.filter((each) => !handedOn.includes(each)));
    noteHandedOn(botId, handedOn.flatMap((each) => heldBubbleId(each.envelope) ?? []));
  }
  return held;
}

function noteHandedOn(botId: BotId, messageIds: string[]): void {
  for (const page of [...handedOnListeners.get(botId) ?? []]) page(messageIds);
}

let webPendingHydrated = false;
let webPendingPersistDeferred = false;
let webPendingAccountWatchAttached = false;

function ensureWebPendingAccountWatch(): void {
  if (webPendingAccountWatchAttached || !isWebClientMode()) return;
  webPendingAccountWatchAttached = true;
  onAccountScope((next) => {
    if (typeof next !== "string") {
      webPendingHydrated = false;
      webPendingPersistDeferred = false;
      if (next === null && typeof window !== "undefined") {
        try { window.sessionStorage.removeItem(WEB_PENDING_STORAGE_KEY); } catch { /* ignore */ }
      }
      return;
    }
    const shouldPersist = webPendingPersistDeferred;
    webPendingPersistDeferred = false;
    if (!webPendingHydrated) {
      hydrateWebPendingStarts();
      for (const [botId, entries] of [...webPendingStarts]) {
        // A page that opened before the account was known read no kept message: it reads again.
        rereadResting(botId, entries[0]?.paneSessionId ?? "");
        void flushWebPendingStartsFor(botId);
      }
    }
    if (shouldPersist) {
      persistWebPendingStarts();
    }
  });
}

let webRetryTimer: ReturnType<typeof setTimeout> | null = null;

/** While this tab keeps a message it is tried once a minute, with a fresh scouts list: nothing else may tell this tab that the computer is up. Ends the hour too. */
function ensureWebRetry(): void {
  if (webRetryTimer !== null || webPendingStarts.size === 0) return;
  webRetryTimer = setTimeout(() => {
    webRetryTimer = null;
    // Not waited for: the list's own update sends too, and a read that never answers must not end the tries.
    void refreshBots();
    for (const botId of [...webPendingStarts.keys()]) void flushWebPendingStartsFor(botId);
    ensureWebRetry();
  }, WEB_RETRY_MS);
}

function persistWebPendingStarts(): void {
  if (!isWebClientMode() || typeof window === "undefined") return;
  ensureWebRetry();
  try {
    if (webPendingStarts.size === 0 && refusedSends.size === 0) {
      webPendingPersistDeferred = false;
      window.sessionStorage.removeItem(WEB_PENDING_STORAGE_KEY);
      return;
    }
    const userId = accountScope();
    if (userId === undefined) {
      webPendingPersistDeferred = true;
      ensureWebPendingAccountWatch();
      return;
    }
    if (userId === null) {
      webPendingPersistDeferred = false;
      window.sessionStorage.removeItem(WEB_PENDING_STORAGE_KEY);
      return;
    }
    webPendingPersistDeferred = false;
    const bots: Record<string, Array<{ text: string; at: string; clientSendId: string; paneSessionId: string }>> = {};
    for (const [botId, entries] of webPendingStarts.entries()) {
      if (!entries.length) continue;
      bots[botId] = entries.slice(0, WEB_PENDING_MAX_PER_BOT).map(({ text, at, clientSendId, paneSessionId }) => ({ text, at, clientSendId, paneSessionId }));
    }
    window.sessionStorage.setItem(WEB_PENDING_STORAGE_KEY, JSON.stringify({ v: 2, userId, bots, refused: Object.fromEntries(refusedSends) }));
  } catch {
    // Private browsing or quota full: keep in-memory map cleanly.
  }
}

function hydrateWebPendingStarts(): void {
  if (!isWebClientMode() || typeof window === "undefined") return;
  ensureWebPendingAccountWatch();
  const userId = accountScope();
  if (userId === undefined) return;
  webPendingHydrated = true;
  try {
    const raw = window.sessionStorage.getItem(WEB_PENDING_STORAGE_KEY);
    if (!raw) return;
    if (userId === null) {
      window.sessionStorage.removeItem(WEB_PENDING_STORAGE_KEY);
      return;
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    // The build before this one kept the scouts at the top level and named no
    // account. The same tab wrote them within the hour, so they stay.
    const bots = parsed && typeof parsed === "object" && !Array.isArray(parsed) && !("v" in parsed)
      ? parsed
      : parsed?.v === 2 && parsed.userId === userId ? parsed.bots : null;
    if (!bots || typeof bots !== "object") {
      window.sessionStorage.removeItem(WEB_PENDING_STORAGE_KEY);
      return;
    }
    if (parsed.refused && typeof parsed.refused === "object") {
      for (const [botId, value] of Object.entries(parsed.refused as Record<string, RefusedSend[]>)) setRefusedSends(botId as BotId, value);
    }
    const cutoff = Date.now() - WEB_PENDING_MAX_AGE_MS;
    let hydratedAny = false;
    for (const [botId, value] of Object.entries(bots as Record<string, unknown>)) {
      if (!Array.isArray(value)) continue;
      const existing = webPendingStarts.get(botId as BotId) ?? [];
      const seenIds = new Set(existing.map((entry) => entry.clientSendId));
      const restored: WebPendingStartEntry[] = [];
      for (const item of value) {
        if (restored.length + existing.length >= WEB_PENDING_MAX_PER_BOT) break;
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const text = typeof rec.text === "string" ? rec.text : "";
        const at = typeof rec.at === "string" ? rec.at : "";
        const clientSendId = typeof rec.clientSendId === "string" ? rec.clientSendId : "";
        const paneSessionId = typeof rec.paneSessionId === "string" ? rec.paneSessionId : `bot-resting:${botId}`;
        const parsedAt = Date.parse(at);
        if (!text || !clientSendId || seenIds.has(clientSendId) || !Number.isFinite(parsedAt)) continue;
        seenIds.add(clientSendId);
        if (parsedAt < cutoff) {
          setRefusedSends(botId as BotId, [...refusedSends.get(botId as BotId) ?? [], { messageId: clientSendId, text, error: WAITED_AN_HOUR }]);
          continue;
        }
        restored.push({ text, at, clientSendId, paneSessionId, envelope: heldEnvelope(paneSessionId, text, at, clientSendId) });
      }
      const entries = [...restored, ...existing];
      if (entries.length) {
        webPendingStarts.set(botId as BotId, entries);
        noteBotSendQueued(botId as BotId);
        hydratedAny = true;
      }
    }
    if (hydratedAny) ensureWebPendingFlushListener();
    // Under this account from now on, whichever build wrote them.
    persistWebPendingStarts();
  } catch {
    // Ignore unreadable sessionStorage state.
  }
}
function makeLaunchId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(16)}-0000-4000-8000-${Math.random().toString(16).slice(2, 14).padEnd(12, "0")}`;
}

/** Active cloud launch id per scout (both desktop & web) so the UI shows live stage progress. */
const activeBotLaunches = new Map<BotId, string>();
/** Incremented on explicit cancel/reset so overlapping web sends whose server launchId differs are never dropped as cancelled. */
const botLaunchCancelGeneration = new Map<BotId, number>();
const launchListeners = new Set<(botId: BotId, cleared: boolean) => void>();

export function getBotActiveLaunchId(botId: BotId): string | null {
  return activeBotLaunches.get(botId) ?? null;
}

/** `cleared`: the person took the messages back, so how the launch ended no longer matters. */
export function noteBotActiveLaunchId(botId: BotId, launchId: string | null, cleared = false): void {
  const prev = activeBotLaunches.get(botId) ?? null;
  if (prev === launchId && !cleared) return;
  if (launchId) activeBotLaunches.set(botId, launchId);
  else activeBotLaunches.delete(botId);
  for (const listener of [...launchListeners]) {
    try { listener(botId, cleared); } catch { /* ignore */ }
  }
}

export function subscribeBotActiveLaunch(listener: (botId: BotId, cleared: boolean) => void): () => void {
  launchListeners.add(listener);
  return () => { launchListeners.delete(listener); };
}

function ensureWebPendingHydrated(): void {
  if (webPendingHydrated) return;
  hydrateWebPendingStarts();
}

/** Drops this window's kept messages and launch of one scout (Cancel took them back). */
function clearBotPendingStarts(botId: BotId): void {
  ensureWebPendingHydrated();
  botLaunchCancelGeneration.set(botId, (botLaunchCancelGeneration.get(botId) ?? 0) + 1);
  shownHeldStarts.delete(botId);
  webPendingStarts.delete(botId);
  persistWebPendingStarts();
  noteBotActiveLaunchId(botId, null, true);
}

/**
 * Takes back one kept first message of a scout, or all of them, on this
 * computer's brain and in this window. True when none is left.
 */
async function dropHeldStarts(botId: BotId, messageId: string | null): Promise<boolean> {
  ensureWebPendingHydrated();
  if (isWebClientMode()) {
    const left = messageId ? (webPendingStarts.get(botId) ?? []).filter((entry) => entry.clientSendId !== messageId) : [];
    if (left.length) {
      webPendingStarts.set(botId, left);
      persistWebPendingStarts();
      return false;
    }
  } else if (window.ade?.bots?.call) {
    // An id a bubble got from its time (`heldBubbleId`) is not one the brain knows: it takes all of them back.
    const clientSendId = messageId && !messageId.startsWith(HELD_AT_ID_PREFIX) ? messageId : null;
    const answer = await window.ade.bots.call<{ left?: unknown } | null>(
      { botId, method: "chat.cancelStart", ...(clientSendId ? { args: { clientSendId } } : {}) },
      { machineId: THIS_MACHINE_ID },
    );
    if (typeof answer?.left === "number" && answer.left > 0) {
      const shown = (shownHeldStarts.get(botId) ?? []).filter((each) => heldBubbleId(each.envelope) !== clientSendId);
      if (shown.length) shownHeldStarts.set(botId, shown);
      else shownHeldStarts.delete(botId);
      return false;
    }
  }
  clearBotPendingStarts(botId);
  return true;
}

let webFlushAttached = false;
const webFlushes = new Map<BotId, Promise<void>>();
/** Count of in-flight web `botLaunchStart` sends per scout, so a history read meanwhile never says that nothing waits. */
const inFlightWebLaunchSends = new Map<BotId, number>();

function clearDeadCloudHome(botId: BotId): Promise<void> {
  // The launch that made it is over with it: the next start is a new one.
  noteBotActiveLaunchId(botId, null);
  const home = botsSnapshot().byId.get(botId)?.home;
  return writeBotPart({
    part: "home",
    botId,
    value: { kind: "cloud", instanceId: null, deviceId: null, machineKey: null, ...(home?.kind === "cloud" ? cloudSizeFieldsOf(home) : {}), chosenAt: new Date().toISOString() },
  });
}

/**
 * Hosted web client (no local computer): starts the scout's DAEX Cloud
 * computer through the account server. False: cancelled meanwhile.
 */
async function startWebLaunchFor(botId: BotId, messageId: string): Promise<boolean> {
  const accountCall = window.ade?.adeCloud?.accountCall;
  if (!accountCall) throw new Error(`This window can't start ${BRAND.CLOUD_NAME} computers yet.`);
  const bot = botsSnapshot().byId.get(botId);
  const failure = `Couldn't start ${bot?.name || `this ${BRAND.BOT_NOUN}`}'s ${BRAND.CLOUD_NAME} computer.`;
  const startOne = async (launchId: string) => await accountCall({
    call: "botLaunchStart",
    launchId,
    botId,
    name: bot?.name || BRAND.BOT_NOUN,
    projectOrigin: bot?.project?.origin ?? null,
    messageId,
    sizeId: bot?.home?.kind === "cloud" ? cloudSizeOfFields(bot.home) : null,
  });
  const cachedLaunchId = getBotActiveLaunchId(botId);
  let launchId = cachedLaunchId ?? makeLaunchId();
  const cancelGen = botLaunchCancelGeneration.get(botId) ?? 0;
  const cancelled = () => (botLaunchCancelGeneration.get(botId) ?? 0) !== cancelGen;
  // Published BEFORE the call (which blocks while the computer is made), so
  // the chat's line follows its stages at once.
  noteBotActiveLaunchId(botId, launchId);
  inFlightWebLaunchSends.set(botId, (inFlightWebLaunchSends.get(botId) ?? 0) + 1);
  try {
    let answer = await startOne(launchId);
    if (cancelled()) return false;
    // A cached launch that already ended: a fresh one, never its old record.
    // Its computer may be deleted by now; one that still exists is the answer
    // to the fresh start too (one computer per scout).
    if (answer.ok && cachedLaunchId && (answer.result.state === "failed" || answer.result.state === "cancelled" || answer.result.state === "done")) {
      launchId = makeLaunchId();
      noteBotActiveLaunchId(botId, launchId);
      answer = await startOne(launchId);
      if (cancelled()) return false;
    }
    if (!answer.ok) throw new Error(answer.message || failure);
    if (answer.result.state === "failed" || answer.result.state === "cancelled") throw new Error(answer.result.error || failure);
    noteBotActiveLaunchId(botId, answer.result.launchId || launchId);
    return true;
  } catch (error) {
    if (getBotActiveLaunchId(botId) === launchId) noteBotActiveLaunchId(botId, null);
    throw error;
  } finally {
    const left = (inFlightWebLaunchSends.get(botId) ?? 1) - 1;
    if (left > 0) inFlightWebLaunchSends.set(botId, left);
    else inFlightWebLaunchSends.delete(botId);
  }
}

function flushWebPendingStartsFor(botId: BotId): Promise<void> {
  ensureWebPendingHydrated();
  const running = webFlushes.get(botId);
  if (running) return running;
  if (!webPendingStarts.get(botId)?.length) return Promise.resolve();
  const flush = Promise.resolve().then(() => sendWebPendingStarts(botId)).finally(() => { webFlushes.delete(botId); });
  webFlushes.set(botId, flush);
  return flush;
}

async function sendWebPendingStarts(botId: BotId): Promise<void> {
  while (true) {
    const current = webPendingStarts.get(botId);
    const next = current?.[0];
    if (!next) break;
    if (Date.now() - Date.parse(next.at) > WEB_PENDING_MAX_AGE_MS) {
      refuseWebPending(botId, next, WAITED_AN_HOUR);
      continue;
    }
    // Re-read the scout's current home & session on every iteration so a
    // mid-flush move never sends a queued message to its former computer.
    const snap = botsSnapshot();
    const bot = snap.byId.get(botId);
    if (!bot) {
      if (snap.load === "ready") {
        webPendingStarts.delete(botId);
        persistWebPendingStarts();
      }
      break;
    }
    const home = bot.home?.kind === "cloud" ? bot.home : null;
    const machineKey = home?.machineKey ?? null;
    const sessionId = bot.status?.sessionId ?? null;
    if (!machineKey || !sessionId) break;
    try {
      const result = await window.ade.bots.call<unknown>(
        { botId, method: "chat.send", args: { sessionId, text: next.text, clientSendId: next.clientSendId } },
        // Named as a cloud home, so the account's queue takes it while the computer is not connected here.
        { machineId: machineKey, cloudInstanceId: home?.instanceId ?? null },
      );
      if (isBotComputerGoneSend(result)) {
        await clearDeadCloudHome(botId);
        noteBotSendQueued(botId);
        try {
          await startWebLaunchFor(botId, next.clientSendId);
        } catch (launchError) {
          forgetBotSendQueued(botId);
          console.warn("[bots] relaunching deleted cloud computer failed", { botId, error: launchError });
        }
        break;
      }
      assertSendTaken(result);
      if (isBotQueuedSend(result)) {
        noteBotSendQueued(botId);
        noteAdeCloudQueuedSend(
          { machineKey, chatId: sessionId },
          { state: "sent", messageId: result.messageId, wake: result.wake },
          { text: next.text, provider: null, modelId: null },
        );
      }
      dropWebPending(botId, next.clientSendId);
      persistWebPendingStarts();
      noteHandedOn(botId, [next.clientSendId]);
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      // Anything but a refusal for good: kept, and tried again in a minute or on the next bots registry update.
      if (typeof code !== "string" || !FINAL_QUEUE_REFUSAL_CODES.has(code)) break;
      // Taken back, or of an account that has left, while it was out: no refusal to show.
      if (webPendingStarts.get(botId)?.some((entry) => entry.clientSendId === next.clientSendId)) refuseWebPending(botId, next, (error as Error).message);
    }
  }
}

function dropWebPending(botId: BotId, clientSendId: string): void {
  const remaining = (webPendingStarts.get(botId) ?? []).filter((entry) => entry.clientSendId !== clientSendId);
  if (remaining.length) webPendingStarts.set(botId, remaining);
  else webPendingStarts.delete(botId);
}

/** This tab stops trying: the message stays with its reason and holds back no other. */
function refuseWebPending(botId: BotId, entry: { clientSendId: string; text: string }, error: string): void {
  dropWebPending(botId, entry.clientSendId);
  setRefusedSends(botId, [...refusedSends.get(botId) ?? [], { messageId: entry.clientSendId, text: entry.text, error }]);
  persistWebPendingStarts();
}

function ensureWebPendingFlushListener(): void {
  if (webFlushAttached) return;
  webFlushAttached = true;
  askBeforeLeaving(() => webPendingStarts.size > 0);
  subscribeBots(() => {
    for (const botId of [...webPendingStarts.keys()]) {
      void flushWebPendingStartsFor(botId);
    }
  });
}

// The person's words: a sign-out or another account drops them.
registerAccountOwnedCache("botShownHeldStarts", () => {
  const clearedLaunchIds = [...activeBotLaunches.keys()];
  for (const botId of [...clearedLaunchIds, ...webPendingStarts.keys(), ...shownHeldStarts.keys()]) {
    botLaunchCancelGeneration.set(botId, (botLaunchCancelGeneration.get(botId) ?? 0) + 1);
  }
  shownHeldStarts.clear();
  webPendingStarts.clear();
  brainKeeps.clear();
  for (const botId of [...refusedSends.keys()]) setRefusedSends(botId, []);
  inFlightWebLaunchSends.clear();
  webPendingHydrated = false;
  webPendingPersistDeferred = false;
  persistWebPendingStarts();
  activeBotLaunches.clear();
  for (const botId of clearedLaunchIds) {
    for (const listener of [...launchListeners]) {
      try { listener(botId, true); } catch { /* ignore */ }
    }
  }
});
/** While a scout's home rests, its open pages hear what this window does with its kept messages (no computer sends events). */
const restingListeners = new Map<BotId, Set<(event: AgentChatEventEnvelope) => void>>();

function listenResting(botId: BotId, listener: (event: AgentChatEventEnvelope) => void): () => void {
  const listeners = restingListeners.get(botId) ?? new Set();
  restingListeners.set(botId, listeners.add(listener));
  return () => {
    listeners.delete(listener);
    if (!listeners.size && restingListeners.get(botId) === listeners) restingListeners.delete(botId);
  };
}

function emitResting(botId: BotId, envelope: AgentChatEventEnvelope): void {
  for (const listener of [...restingListeners.get(botId) ?? []]) {
    try { listener(envelope); } catch { /* a listener's failure is its own */ }
  }
}

/** Tells a resting scout's open page to read its history again. */
function rereadResting(botId: BotId, sessionId: string, takenBackMessageIds?: string[]): void {
  if (!sessionId) return;
  emitResting(botId, {
    sessionId,
    timestamp: new Date().toISOString(),
    event: { type: "session_meta_updated", historyInvalidated: true, ...(takenBackMessageIds ? { takenBackMessageIds } : {}) },
  } as AgentChatEventEnvelope);
}

/** Drops one kept message from this window's lists (its start failed before anything kept it). */
function forgetShownStart(botId: BotId, envelope: AgentChatEventEnvelope): void {
  const shown = (shownHeldStarts.get(botId) ?? []).filter((entry) => entry.envelope !== envelope);
  if (shown.length) shownHeldStarts.set(botId, shown);
  else shownHeldStarts.delete(botId);
  const web = (webPendingStarts.get(botId) ?? []).filter((entry) => entry.envelope !== envelope);
  if (web.length) webPendingStarts.set(botId, web);
  else webPendingStarts.delete(botId);
  persistWebPendingStarts();
}

/** Whether a first message still waits for the scout's computer (kept by this computer's brain, or by this tab). */
export async function hasHeldStarts(botId: BotId): Promise<boolean> {
  ensureWebPendingHydrated();
  if (isWebClientMode()) return Boolean(webPendingStarts.get(botId)?.length);
  return (await readBrainHeld(botId)).length > 0;
}

/** A shown bubble whose message the brain no longer keeps is dropped after this (a read during its send sees nothing kept yet). */
const SHOWN_HELD_START_KEEP_MS = 60_000;
/** This computer's brain hands a kept message to the account's queue moments after the scout's home is written: how often a live page looks for it. */
const HELD_HAND_ON_READS = 8;
const HELD_HAND_ON_GAP_MS = 1_000;

/** The Cancel id of a kept message whose own id this window does not know: its time. */
const HELD_AT_ID_PREFIX = "held-at:";

/** The id a waiting bubble's Cancel names: the message's own, also where the bubble carries no send id. */
function heldBubbleId(envelope: AgentChatEventEnvelope): string | null {
  return envelope.event.type === "user_message" ? cloudQueuedBubbleMessageId(envelope.event) : null;
}

/**
 * A message kept for a resting scout: its queued bubble with a Cancel, as in
 * any cloud chat, or (`queued: false`) a plain sent bubble for one its
 * computer already took.
 */
function heldEnvelope(sessionId: string, text: string, timestamp: string, clientSendId: string | null, queued = true, cancelId: string | null = clientSendId): AgentChatEventEnvelope {
  return {
    sessionId,
    timestamp,
    event: {
      type: "user_message",
      text,
      ...(queued ? {
        deliveryState: "queued",
        metadata: cloudQueuedBubbleMetadata({ messageId: cancelId ?? `${HELD_AT_ID_PREFIX}${timestamp}`, state: "queued" }),
      } : {}),
      ...(clientSendId ? { clientSendId } : {}),
    },
  } as AgentChatEventEnvelope;
}

/**
 * Whether the saved chat already has this held message: the same send id, or
 * the same words sent at or after it was kept (an earlier line with the same
 * words is another message).
 */
function savedChatHas(events: readonly AgentChatEventEnvelope[], held: AgentChatEventEnvelope): boolean {
  if (held.event.type !== "user_message") return true;
  const { text, clientSendId } = held.event;
  const heldAt = Date.parse(held.timestamp);
  return events.some((envelope) => {
    if (envelope.event.type !== "user_message") return false;
    if (clientSendId && envelope.event.clientSendId === clientSendId) return true;
    if (envelope.event.text !== text) return false;
    const at = Date.parse(envelope.timestamp);
    return !Number.isFinite(heldAt) || !Number.isFinite(at) || at >= heldAt;
  });
}

function where(): string {
  return `in a ${BRAND.BOT_NOUN}'s chat`;
}

export function createBotAgentChatApi(botId: BotId, home: BotChatHome): MachineBoundAgentChatApi {
  if (isWebClientMode()) {
    // Hydrate and flush any tab-stored pending start messages even if a reload
    // opens directly onto a now-live cloud scout.
    ensureWebPendingHydrated();
    if (webPendingStarts.get(botId)?.length) {
      ensureWebPendingFlushListener();
      void flushWebPendingStartsFor(botId);
    }
  }
  const call = async <T>(method: string, args?: unknown): Promise<T> => {
    const target = home.target;
    if (!target) throw new Error(`This ${BRAND.BOT_NOUN}'s ${BRAND.CLOUD_NAME} computer isn't made yet. Send it a message and it starts.`);
    return await window.ade.bots.call<T>({ botId, method: `chat.${method}` as BotsCallMethod, ...(args === undefined ? {} : { args }) }, target);
  };

  const savedRead = async (args: { before?: number | null } = {}) => {
    const savedChats = window.ade?.cloud?.savedChats;
    if (!savedChats || !home.machineKey || !home.sessionId) return null;
    return await savedChats.read({ machineKey: home.machineKey, chatId: home.sessionId, ...(args.before != null ? { before: args.before } : {}) });
  };

  const resyncs = new Map<(event: AgentChatEventEnvelope) => void, () => void>();
  const onMissed = () => { for (const resync of [...resyncs.values()]) resync(); };
  const drain = createBotEventDrain(botId, (cursor) =>
    call<PersonalChatStreamEventsResult>("streamEvents", { cursor, limit: 200 }), onMissed);
  const chatPush = createBotChatPush(botId, () => home.target, drain, (cursor) =>
    call<PersonalChatStreamEventsResult>("streamEvents", { cursor, limit: 200 }), onMissed);
  // A project's CTO scout: one subscription to its project runtime's pushed
  // chat stream on the home, shared by every listener on the page.
  const pushListeners = new Set<(event: AgentChatEventEnvelope) => void>();
  let stopPush: (() => void) | null = null;
  const subscribePushed = (pin: OpenProjectBinding, listener: (event: AgentChatEventEnvelope) => void) => {
    pushListeners.add(listener);
    if (!stopPush) {
      stopPush = window.ade.agentChat.onEvent((envelope: AgentChatEventEnvelope) => {
        for (const each of [...pushListeners]) {
          try { each(envelope); } catch { /* a listener's failure is its own */ }
        }
      }, pin, { onResync: onMissed });
    }
    return () => {
      pushListeners.delete(listener);
      if (pushListeners.size || !stopPush) return;
      stopPush();
      stopPush = null;
    };
  };
  // A call that starts or moves a turn: the fallback reader reads while it runs.
  const acting = <A, R>(fn: (args: A) => Promise<R>) => async (args: A): Promise<R> => {
    try {
      return await fn(args);
    } finally {
      drain.noteActive();
    }
  };

  // Sends the account's queue took, by chat: the pane asks once per send
  // (`consumeQueuedByAccount`) so it starts no turn and keeps the composer free.
  // Counted: two sends can both be taken before the pane asks about the first.
  const queuedByAccount = new Map<string, number>();
  const noteQueuedByAccount = (sessionId: string) => queuedByAccount.set(sessionId, (queuedByAccount.get(sessionId) ?? 0) + 1);
  /** The chat id the page shows this chat under (its history read names it). */
  let paneSessionId = "";
  /** The kept first messages this page shows now, by their bubble's Cancel id. */
  const heldNow = new Set<string>();

  /**
   * The messages this computer's brain (`chat.heldStart`, from its kept asks
   * on disk) or this tab still keeps for the scout, as queued bubbles. Read
   * with the history, so each bubble is there again after the page reopens,
   * also in a live chat: that one does not have them yet. `events`: the live
   * chat's. One it has already (the answer to its send was lost) is left out,
   * by the id it was sent with: the same words can be sent twice.
   */
  const readKeptHere = async (sessionId: string, events: readonly AgentChatEventEnvelope[] = []): Promise<AgentChatEventEnvelope[]> => {
    const inChat = new Set<unknown>(events.flatMap(({ event }) => (event.type === "user_message" && event.clientSendId) || []));
    let held: AgentChatEventEnvelope[] = [];
    if (isWebClientMode()) {
      ensureWebPendingHydrated();
      held = (webPendingStarts.get(botId) ?? []).filter((entry) => !inChat.has(entry.clientSendId)).map((entry) => ({ ...entry.envelope, sessionId }));
    } else {
      let kept: BrainHeld[];
      try {
        kept = (await readBrainHeld(botId)).filter((entry) => !inChat.has(entry.sentAs));
      } catch {
        // An older brain, or none: nothing is known to wait here.
        return [];
      }
      const shown = [...(shownHeldStarts.get(botId) ?? [])];
      held = kept.map((entry) => {
        // The bubble this window showed when it sent these words: the same one again.
        const index = shown.findIndex((each) => each.text === entry.text);
        // Unchanged, its time included: the transcript joins two copies only when they are equal.
        if (index >= 0) return { ...shown.splice(index, 1)[0]!.envelope, sessionId };
        // Otherwise display only, so no send id: an id here would read as delivered
        // to the pane and hide the queue row the same message gets once it is handed on.
        // Its Cancel still names it.
        const envelope = heldEnvelope(sessionId, entry.text, entry.at, null, true, typeof entry.clientSendId === "string" ? entry.clientSendId : null);
        // Shown from now on, so it goes when the message is handed on.
        shownHeldStarts.set(botId, [...(shownHeldStarts.get(botId) ?? []), { text: entry.text, at: Date.now(), envelope, taken: true }]);
        return envelope;
      });
      if (!held.length) {
        const fresh = (shownHeldStarts.get(botId) ?? []).filter((each) => Date.now() - each.at < SHOWN_HELD_START_KEEP_MS);
        if (fresh.length) shownHeldStarts.set(botId, fresh);
        else shownHeldStarts.delete(botId);
      }
    }
    heldNow.clear();
    for (const envelope of held) {
      const messageId = heldBubbleId(envelope);
      if (messageId) heldNow.add(messageId);
    }
    return held;
  };
  /** What waits for the scout, here or in the account's queue. `waiting`: that queue still holds a message for the chat (its rows are the pane's own). */
  const readHeld = async (sessionId: string): Promise<{ envelopes: AgentChatEventEnvelope[]; waiting: boolean }> => {
    const kept = await readKeptHere(sessionId);
    // Handed on already: the account's queue keeps it for the scout's chat until its computer takes it.
    return kept.length ? { envelopes: kept, waiting: isWebClientMode() } : await readAccountQueue(sessionId);
  };
  /**
   * The account's queue for the scout's chat: one chat on one computer (its
   * machine key and chat id), read only; it wakes nothing. Waiting messages
   * are the pane's own queue rows (`useAdeCloudChatQueue`, with Cancel and
   * failures): this names the chat's address for it and reads it, so they
   * show on a reopen. Only delivered ones (its computer took them, the saved
   * copy may not have them yet) come back here, as sent bubbles.
   */
  const readAccountQueue = async (sessionId: string): Promise<{ envelopes: AgentChatEventEnvelope[]; waiting: boolean }> => {
    const read = window.ade?.adeCloud?.chatMessages;
    if (!read || !home.machineKey || !home.sessionId) return { envelopes: [], waiting: false };
    rememberAdeCloudChatAddress(home.sessionId, home.machineKey);
    try {
      const messages = await read({ machineKey: home.machineKey, chatId: home.sessionId });
      void refreshAdeCloudChatQueue(home.machineKey, home.sessionId);
      const rows = messages ?? [];
      const envelopes = rows
        .filter((message) => message.state === "delivered" && Date.now() - message.updatedAt < HELD_DELIVERED_SHOW_MS)
        .sort((left, right) => left.seq - right.seq)
        .map((message) => heldEnvelope(sessionId, message.text, new Date(message.createdAt).toISOString(), message.messageId, false));
      return { envelopes, waiting: rows.some(queuedMessageOpen) };
    } catch {
      // Not readable now (offline, an older server): the next open reads again.
      return { envelopes: [], waiting: false };
    }
  };
  // The page says it too (after a restart of this window as well), only
  // for a message still waiting: a taken one would say so past its reply.
  // `waiting`: the account's queue still holds one; a brain-held bubble counts while the saved chat lacks it.
  const stillWaits = (envelopes: readonly AgentChatEventEnvelope[], waiting: boolean): boolean => waiting
    || (inFlightWebLaunchSends.get(botId) ?? 0) > 0
    || envelopes.some((envelope) => envelope.event.type === "user_message" && envelope.event.deliveryState === "queued");
  const withHeld = async <T extends { events: AgentChatEventEnvelope[] }>(sessionId: string, read: T): Promise<T> => {
    const { envelopes, waiting } = await readHeld(sessionId);
    const fresh = envelopes.filter((envelope) => !savedChatHas(read.events, envelope));
    if (stillWaits(fresh, waiting)) noteBotSendQueued(botId);
    else forgetBotSendQueued(botId);
    return fresh.length ? { ...read, events: [...read.events, ...fresh] } : read;
  };
  /**
   * The home went live with a message still on its way. The live chat does not
   * have it yet, so the account's queue shows it: this names that queue to the
   * pane, once this computer's brain has handed the message on. A message that
   * waits nowhere had its turn before this page connected (no event says so
   * here), so the wait ends; a turn that starts later ends it on the page.
   */
  let settleGeneration = 0;
  let activeSettleGen: number | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let settleWake: (() => void) | null = null;
  let eventListeners = 0;
  const stopSettleQueued = () => {
    settleGeneration += 1;
    activeSettleGen = null;
    if (settleTimer != null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    const wake = settleWake;
    settleWake = null;
    wake?.();
  };
  const settleQueuedOnLive = async (sessionId: string): Promise<void> => {
    if (activeSettleGen !== null || home.resting || !isBotSendQueued(botId)) return;
    const gen = ++settleGeneration;
    activeSettleGen = gen;
    try {
      for (let read = 0; read < HELD_HAND_ON_READS; read += 1) {
        if (gen !== settleGeneration || home.resting || sessionId !== paneSessionId || !isBotSendQueued(botId)) return;
        if (read > 0) {
          await new Promise<void>((resolve) => {
            settleWake = resolve;
            settleTimer = setTimeout(() => {
              settleTimer = null;
              settleWake = null;
              resolve();
            }, HELD_HAND_ON_GAP_MS);
          });
          if (gen !== settleGeneration || home.resting || sessionId !== paneSessionId || !isBotSendQueued(botId)) return;
        }
        const { envelopes, waiting } = await readHeld(sessionId);
        if (gen !== settleGeneration || home.resting || sessionId !== paneSessionId) return;
        if (waiting) return;
        if (!stillWaits(envelopes, waiting)) {
          forgetBotSendQueued(botId);
          return;
        }
      }
    } finally {
      if (activeSettleGen === gen) activeSettleGen = null;
    }
  };

  const hasFiles = (args: Record<string, unknown>): boolean =>
    (Array.isArray(args.attachments) && args.attachments.length > 0)
    || (Array.isArray(args.contextAttachments) && args.contextAttachments.length > 0);

  const startWebLaunch = (messageId: string): Promise<boolean> => startWebLaunchFor(botId, messageId);

  /** This computer's brain keeps the words and starts the scout's computer; the same id is the same message. */
  const startOnBrain = async (text: string, clientSendId: string, behind = false): Promise<void> => {
    const existingLaunchId = getBotActiveLaunchId(botId);
    // `behind`: the scout has its computer, so nothing starts unless the brain says so.
    const proposedLaunchId = existingLaunchId ?? (behind ? null : makeLaunchId());
    const cancelGen = botLaunchCancelGeneration.get(botId) ?? 0;
    // Published BEFORE the call, as above.
    if (proposedLaunchId) noteBotActiveLaunchId(botId, proposedLaunchId);
    try {
      const started = await window.ade.bots.call<{ launchId?: string | null }>(
        { botId, method: "chat.startScout", args: { text, clientSendId, ...(proposedLaunchId ? { launchId: proposedLaunchId } : {}) } },
        { machineId: THIS_MACHINE_ID },
      );
      // Cancelled meanwhile: its launch is not this scout's any more.
      if (started?.launchId && (botLaunchCancelGeneration.get(botId) ?? 0) === cancelGen) noteBotActiveLaunchId(botId, started.launchId);
    } catch (error) {
      if (!existingLaunchId && getBotActiveLaunchId(botId) === proposedLaunchId) noteBotActiveLaunchId(botId, null);
      throw error;
    }
  };

  /** The id the page knows this send by, so a Cancel there finds it. */
  const sendIdOf = (args: Record<string, unknown>): string => (typeof args.clientSendId === "string" && args.clientSendId.trim()) || newClientSendId();

  /**
   * A message for a scout with no computer (a new one, or one whose computer
   * was deleted): it is kept, a computer starts, and it goes once when that
   * computer is up. Only words: files wait until then. `behind`: the scout has
   * a computer, but an earlier message is still kept, so this one waits behind it.
   */
  const sendFirst = async (args: Record<string, unknown>, behind = false): Promise<void> => {
    if (hasFiles(args)) throw new Error(`Send the words first; files can go once its ${BRAND.CLOUD_NAME} computer is up.`);
    if (isWebClientMode()) {
      ensureWebPendingHydrated();
      if ((webPendingStarts.get(botId)?.length ?? 0) >= WEB_PENDING_MAX_PER_BOT) {
        throw new Error(`Too many messages are already waiting for this ${BRAND.BOT_NOUN} to start. Cancel one or wait for its ${BRAND.CLOUD_NAME} computer to come up.`);
      }
    }
    const sessionId = typeof args.sessionId === "string" ? args.sessionId : "";
    if (sessionId) paneSessionId = sessionId;
    // It waits from the moment it goes: the answer waits on the account's
    // launch start, and nothing runs here meanwhile.
    const wasQueued = isBotSendQueued(botId);
    noteBotSendQueued(botId);
    const clientSendId = sendIdOf(args);
    // The words as they are kept (`chat.startScout`: trimmed, capped), so the
    // saved line that later carries them replaces this bubble; what the
    // person saw goes beside them.
    const text = (typeof args.text === "string" ? args.text : "").trim().slice(0, BOT_ASK_MAX_TEXT_CHARS);
    const displayText = typeof args.displayText === "string" ? args.displayText.trim() : "";
    const at = new Date().toISOString();
    const envelope = heldEnvelope(sessionId, text, at, clientSendId);
    if (displayText && displayText !== text && envelope.event.type === "user_message") envelope.event.displayText = displayText;
    heldNow.add(clientSendId);
    // Kept before the call: a reload, or a history read while it is out, has it.
    if (isWebClientMode()) {
      ensureWebPendingHydrated();
      ensureWebPendingFlushListener();
      webPendingStarts.set(botId, [...(webPendingStarts.get(botId) ?? []), { text, at, clientSendId, paneSessionId: sessionId, envelope }]);
      persistWebPendingStarts();
    } else {
      shownHeldStarts.set(botId, [...(shownHeldStarts.get(botId) ?? []), { text, at: Date.now(), envelope }]);
    }
    const kept = () => (isWebClientMode() ? webPendingStarts : shownHeldStarts).get(botId)
      ?.some((entry) => entry.envelope === envelope) ?? false;
    try {
      if (!isWebClientMode()) {
        await startOnBrain(text, clientSendId, behind);
        const shown = shownHeldStarts.get(botId)?.find((entry) => entry.envelope === envelope);
        if (shown) shown.taken = true;
        // Sent on at once: the chat brings the real message, so no bubble comes.
        if (behind && !home.resting) await readBrainHeld(botId).catch(() => undefined);
      } else if (!behind) await startWebLaunch(clientSendId);
    } catch (error) {
      heldNow.delete(clientSendId);
      forgetShownStart(botId, envelope);
      if (!wasQueued) forgetBotSendQueued(botId);
      throw error;
    }
    // Cancelled or sent on while the call was out: no bubble comes back.
    if (!kept()) return;
    noteBotSendQueued(botId);
    noteQueuedByAccount(sessionId);
    emitResting(botId, envelope);
    if (isWebClientMode()) void flushWebPendingStartsFor(botId);
  };

  /** The page's chat drops the kept messages the person took back, and reads its history again. */
  const dropTakenBack = (takenBackMessageIds: string[]) => {
    if (paneSessionId) rereadResting(botId, paneSessionId, takenBackMessageIds);
  };

  const cancelHeld = async (messageId: string): Promise<void> => {
    const launchId = getBotActiveLaunchId(botId);
    const noneLeft = await dropHeldStarts(botId, messageId);
    const takenBack = noneLeft ? [...heldNow, messageId] : [messageId];
    heldNow.delete(messageId);
    if (noneLeft) {
      heldNow.clear();
      forgetBotSendQueued(botId);
      // Nothing waits for the computer any more. One that is up already just goes to sleep.
      if (launchId && window.ade?.adeCloud?.accountCall) {
        const cancelAnswer = await window.ade.adeCloud.accountCall({ call: "cancelLaunch", launchId }).catch((error: unknown) => {
          console.warn("[bots] cancelling cloud launch failed", { botId, launchId, error });
          return null;
        });
        if (cancelAnswer && !cancelAnswer.ok) {
          console.warn("[bots] cancelling cloud launch refused", { botId, launchId, status: cancelAnswer.status, message: cancelAnswer.message });
        }
      }
    }
    dropTakenBack(takenBack);
  };

  const retryHeldSends = async (): Promise<void> => {
    // Awake: nothing to start, and what is kept is tried by itself.
    if (!home.resting) return;
    const { envelopes } = await readHeld(paneSessionId);
    // One start serves every kept message: the newest is sent again under its own id.
    const newest = envelopes.filter((envelope) => envelope.event.type === "user_message" && envelope.event.deliveryState === "queued").at(-1);
    if (newest?.event.type !== "user_message") return;
    const messageId = cloudQueuedBubbleMessageId(newest.event);
    if (!messageId || messageId.startsWith(HELD_AT_ID_PREFIX)) throw new Error("Cancel the message, then send it again.");
    noteBotSendQueued(botId);
    try {
      if (isWebClientMode()) await startWebLaunch(messageId);
      else await startOnBrain(newest.event.text, messageId);
    } catch (error) {
      forgetBotSendQueued(botId);
      throw error;
    }
  };

  /** While an earlier message is still kept for this cloud scout, a new one waits behind it. No answer (no brain, an older one): it goes on as it always did. */
  const mustWait = async (args: Record<string, unknown>): Promise<boolean> => {
    // One that lives on a computer of the person now: nothing kept for its cloud computer goes there.
    if (botsSnapshot().byId.get(botId)?.home?.kind !== "cloud") return false;
    if (!home.machineKey || !home.sessionId || !(await hasHeldStarts(botId).catch(() => false))) return false;
    if (hasFiles(args)) throw new Error("An earlier message still waits to be sent. Send files once it's gone, or cancel it first.");
    return true;
  };

  /** The account's queue took the message: its row shows in the chat at once, and the pane's own bubble goes. */
  const noteQueued = (result: BotQueuedSend, machineKey: string, chatId: string, sentSessionId: string, text: string): void => {
    noteBotSendQueued(botId);
    noteAdeCloudQueuedSend(
      { machineKey, chatId },
      { state: "sent", messageId: result.messageId, wake: result.wake },
      { text, provider: home.restingSummary?.provider ?? null, modelId: home.restingSummary?.modelId ?? null },
    );
    noteQueuedByAccount(sentSessionId);
  };

  /**
   * Its computer was deleted: a new one starts for this message. On the
   * desktop this computer's brain writes the home; the web has no brain.
   */
  const sendToNewComputer = async (args: Record<string, unknown>): Promise<void> => {
    if (isWebClientMode()) await clearDeadCloudHome(botId);
    await sendFirst(args);
  };

  const send = async (args: Record<string, unknown>): Promise<void> => {
    const sentSessionId = typeof args.sessionId === "string" ? args.sessionId : "";
    const text = typeof args.text === "string" ? args.text : "";
    if (home.resting && (!home.target || !home.sessionId || !home.machineKey)) {
      await sendFirst(args);
      return;
    }
    // Messages this window still keeps were typed first, so they go first.
    if (isWebClientMode()) await flushWebPendingStartsFor(botId);
    if (await mustWait(args)) {
      await sendFirst(args, true);
      return;
    }
    if (home.resting && home.machineKey && home.sessionId && !hasFiles(args)) {
      // Plain words for a resting home: the account's queue keeps them and
      // wakes the computer, which sends them. Only the chat and the text go
      // (anything more needs the computer itself, which a send then wakes).
      const clientSendId = typeof args.clientSendId === "string" ? args.clientSendId : undefined;
      const result = await call<unknown>("send", { sessionId: home.sessionId, text, ...(clientSendId ? { clientSendId } : {}) });
      if (isBotQueuedSend(result)) {
        noteQueued(result, home.machineKey, home.sessionId, sentSessionId, text);
      } else if (isBotComputerGoneSend(result)) {
        await sendToNewComputer(args);
      } else {
        // Its computer woke meanwhile and took it itself, or its full queue did not.
        assertSendTaken(result);
        drain.noteActive();
      }
      return;
    }
    await home.opening?.();
    const result = await call<unknown>("send", args);
    if (isBotComputerGoneSend(result)) {
      await sendToNewComputer(args);
      return;
    }
    assertSendTaken(result);
    // Its computer is awake, yet a move to a new one holds it: the queue took the words.
    if (isBotQueuedSend(result) && home.machineKey) noteQueued(result, home.machineKey, sentSessionId, sentSessionId, text);
    else if (isBotQueuedSend(result)) noteBotSendQueued(botId);
    else drain.noteActive();
  };

  const refusals = boundChatRefusals(where());
  const voiceMachine = !home.resting && home.target?.machineId;
  const voiceSettingsPin = !voiceMachine ? null : home.projectPin ?? machineScopePin(
    voiceMachine === THIS_MACHINE_ID
      ? { kind: "this", name: "This computer" }
      : { kind: "remote", targetId: voiceMachine, name: voiceMachine },
  );
  const callVoice = async <T,>(method: string, args: unknown): Promise<T> => {
    if (!voiceSettingsPin) throw new Error("Voice needs the Scout's computer to be connected.");
    await home.opening?.();
    return call<T>(method, args);
  };
  const api = {
    ...refusals,
    codex: {
      ...refusals.codex,
      voiceSettingsPin,
      realtimeStart: (args) => callVoice("startCodexRealtime", args),
      realtimeState: (args) => callVoice("getCodexRealtimeState", args),
      realtimeStop: (args) => callVoice("stopCodexRealtime", args),
      geminiStart: (args) => callVoice("startGeminiVoice", args),
      geminiTool: (args) => callVoice("executeGeminiVoiceTool", args),
      geminiSync: (args) => callVoice("syncGeminiVoiceState", args),
      geminiStop: (args) => callVoice("stopGeminiVoice", args),
    },
    list: async () => (home.resting
      ? (home.restingSummary ? [home.restingSummary] : [])
      : call<AgentChatSessionSummary[]>("list").then((rows) => (Array.isArray(rows) ? rows : []))),
    getSummary: async (_args: { sessionId: string }) => (home.resting ? home.restingSummary ?? null : call<AgentChatSessionSummary | null>("getSummary")),
    create: boundChatRefusal(`Starting another chat`, where()),
    send,
    // It works on a computer this window is not connected to: the account's queue takes the words there.
    steer: acting(async (args: Record<string, unknown>): Promise<AgentChatSteerResult> => {
      if ((!home.resting || hasFiles(args)) && !(await mustWait(args))) {
        try {
          return await call<AgentChatSteerResult>("steer", args);
        } catch (error) {
          // No turn runs on a computer that is moving: the words go to the queue as a message, below.
          if (parseCodedErrorMessage(error).code !== CLOUD_COMPUTER_MOVING_CODE || sendCarriesFiles(args)) throw error;
        }
      }
      const clientSendId = sendIdOf(args);
      await send({ sessionId: args.sessionId, text: args.text, displayText: args.displayText, clientSendId });
      return { steerId: clientSendId, queued: true };
    }),
    cancelSteer: (args: unknown) => call<void>("cancelSteer", args),
    editSteer: (args: unknown) => call<void>("editSteer", args),
    moveSteer: (args: unknown) => call<void>("moveSteer", args),
    dispatchSteer: acting((args: unknown) => call("dispatchSteer", args)),
    refreshIntegrations: acting((args: unknown) => call("refreshIntegrations", args)),
    cancelDispatchedSteer: (args: unknown) => call("cancelDispatchedSteer", args),
    // No computer yet: nothing runs that Stop could end.
    interrupt: acting(async (args: AgentChatInterruptArgs) => (home.target
      ? await call<AgentChatInterruptResult>("interrupt", args)
      : { mode: args.mode ?? "stop_and_clear", cancelledQueuedCount: 0 })),
    stopTask: acting((args: unknown) => call("stopTask", args)),
    backgroundCommand: acting((args: unknown) => call("backgroundCommand", args)),
    restoreCancelledQueue: (args: unknown) => call("restoreCancelledQueue", args),
    recoverContinuity: acting((args: AgentChatRecoverContinuityArgs) => call<AgentChatContinuityRecoveryResult>("recoverContinuity", args)),
    continueUsageLimitOnAlternate: acting((args: unknown) => call<AgentChatContinueUsageLimitOnAlternateResult>("continueUsageLimitOnAlternate", args)),
    resumeUsageLimitNow: acting((args: unknown) => call<AgentChatResumeUsageLimitNowResult>("resumeUsageLimitNow", args)),
    recoverTurn: acting((args: unknown) => call("recoverTurn", args)),
    resolveUnprocessedMessage: (args: AgentChatResolveUnprocessedMessageArgs) => (home.resting
      ? Promise.resolve<AgentChatResolveUnprocessedMessageResult>({ steerId: args.steerId, action: args.action, status: "already_completed" })
      : call<AgentChatResolveUnprocessedMessageResult>("resolveUnprocessedMessage", args)),
    dismissPendingInput: (args: unknown) => (home.target ? call("dismissPendingInput", args) : Promise.resolve(undefined)),
    listPendingInputs: () => (home.resting
      ? Promise.resolve<{ requests: PendingInputRequest[] }>({ requests: [] })
      : call<{ requests: PendingInputRequest[] }>("pendingInputs")),
    respondToInput: (args: AgentChatRespondToInputArgs) => args.planAction === "new_chat"
      ? boundChatRefusal("Implementing a plan in a new chat", where())()
      : acting((input: AgentChatRespondToInputArgs) => call<void>("respondToInput", input))(args),
    approve: acting((args: unknown) => call<void>("approve", args)),
    // A resting cloud home takes no live change (none exists before its first
    // computer, and a call would wake it): the composer's pick-sync before a
    // send is a no-op, and the home applies the scout's brain when the send
    // lands. The model is changed in the scout's settings (General).
    // It answers the chat as it stands (nothing changed).
    updateSession: (args: unknown) => (home.resting
      ? Promise.resolve((home.restingSummary ?? {}) as unknown as AgentChatSession)
      : call<AgentChatSession>("updateSession", args)),
    archive: boundChatRefusal("Archiving", where()),
    unarchive: boundChatRefusal("Unarchiving", where()),
    delete: boundChatRefusal(`Deleting a ${BRAND.BOT_NOUN}'s chat (delete the ${BRAND.BOT_NOUN} in its settings)`, where()),
    listEventWaits: (args?: { includeHistory?: boolean }) => home.resting
      ? Promise.resolve([])
      : call<ChatEventWait[]>("listEventWaits", args?.includeHistory ? { includeHistory: true } : {}),
    cancelEventWait: ({ id }: { id: string }) =>
      call<ChatEventWait>("cancelEventWait", { id }),
    listScheduledWork: (args?: AgentChatListScheduledWorkArgs) => (home.resting
      ? Promise.resolve<AgentChatScheduledWorkItem[]>([])
      : call<AgentChatScheduledWorkItem[]>("listScheduledWork", { includeTerminal: args?.includeTerminal === true })),
    reactToMessage: acting((args: AgentChatReactToMessageArgs) =>
      call<AgentChatReactToMessageResult>("reactToMessage", {
        targetKey: args.targetKey,
        emoji: args.emoji,
        ...(args.part ? { part: args.part } : {}),
      })),
    setScheduledWorkItemPaused: (args: unknown) => call("setScheduledWorkItemPaused", args),
    runScheduledWorkNow: acting((args: unknown) => call("runScheduledWorkNow", args)),
    cancelScheduledWork: (args: unknown) => call("cancelScheduledWork", args),
    setScheduledWorkPaused: (args: unknown) => call("setScheduledWorkPaused", args),
    // Model reads go to a live home only: a call to a resting cloud home wakes it.
    getFallbackChain: (args: { sessionId: string }) => (home.resting
      ? Promise.resolve<AgentChatFallbackChainView>({
          sessionId: args.sessionId,
          provider: home.restingSummary?.provider ?? "claude",
          modelId: home.restingSummary?.modelId ?? null,
          fallbackChain: null,
          fallbackChainState: null,
          supported: false,
          unsupportedReason: "Backup models show once it wakes.",
          canFallFromCurrent: false,
          notes: [],
        })
      : call<AgentChatFallbackChainView>("getFallbackChain", args)),
    getContextUsage: (args: { sessionId: string }) => call<AgentChatContextUsage | null>("getContextUsage", args),
    models: (args: unknown) => (home.resting ? Promise.resolve([]) : call("models", args)),
    modelCatalog: (args?: unknown) => (home.resting
      ? Promise.resolve<AgentChatModelCatalog>({ groups: [], fetchedAt: new Date(0).toISOString(), stale: true })
      : call<AgentChatModelCatalog>("modelCatalog", args)),
    slashCommands: (args: { sessionId?: string; provider?: string | null }) =>
      (home.resting
        ? Promise.resolve([])
        : call("slashCommands", args.provider ? { provider: args.provider } : {}).then((rows) => (Array.isArray(rows) ? rows : []))),
    getEventHistory: async (args: { sessionId: string; maxEvents?: number; maxBytes?: number }): Promise<AgentChatEventHistorySnapshot> => {
      paneSessionId = args.sessionId;
      if (home.resting) {
        const page = await savedRead();
        if (page) return await withHeld(args.sessionId, savedChatSnapshot(page, args.sessionId));
        // A scout moved onto DAEX Cloud whose new computer has not booted yet
        // has no saved chat under its new key yet: render the account copy's
        // carried tail (waking nothing) so it never shows an empty welcome.
        let tailEvents: AgentChatEventEnvelope[] = [];
        try {
          const origin = botsSnapshot().byId.get(botId)?.project?.origin ?? undefined;
          const answer = await window.ade?.adeCloud?.accountCall?.({
            call: "botCopy",
            botId,
            ...(origin ? { origin } : {}),
          });
          const copy = answer?.ok && answer.result?.available ? answer.result.copy : null;
          if (copy?.tail) {
            tailEvents = parseCtoCopyTailEnvelopes(copy.tail, {
              sessionId: args.sessionId,
              savedAt: copy.savedAt ?? null,
              fromName: copy.ownerName ?? null,
              includeNotice: true,
            });
          }
        } catch {
          // Best effort: fall back to held/empty.
        }
        return await withHeld(args.sessionId, {
          sessionId: args.sessionId,
          events: tailEvents,
          truncated: false,
          sessionFound: true,
          hasOlderHistory: false,
          tailStartOffset: 0,
        } as AgentChatEventHistorySnapshot);
      }
      const history = await call<AgentChatEventHistorySnapshot>("getEventHistory", args);
      // Only a cloud scout's messages are kept here; they are not in its chat yet.
      // Read last: one sent on during the history read must not show as waiting.
      const kept = botsSnapshot().byId.get(botId)?.home?.kind === "cloud" ? await readKeptHere(args.sessionId, history?.events) : [];
      if (kept.length) noteBotSendQueued(botId);
      void settleQueuedOnLive(args.sessionId);
      return history && kept.length ? { ...history, events: [...history.events, ...kept] } : history;
    },
    getEventHistoryPage: async (args: { sessionId: string; beforeOffset: number }): Promise<AgentChatEventHistoryPage> => {
      if (home.resting) {
        const page = await savedRead({ before: args.beforeOffset || null });
        return page
          ? savedChatHistoryPage(page, args.sessionId)
          : { sessionId: args.sessionId, events: [], startOffset: 0, hasMore: false, sessionFound: true } as AgentChatEventHistoryPage;
      }
      return await call<AgentChatEventHistoryPage>("getEventHistoryPage", args);
    },
    getAttachmentStagingMode: async () => CONSERVATIVE_ATTACHMENT_STAGING_MODE,
    saveTempAttachment: (args: { data: string; filename: string }) => {
      // The file goes with a send, which wakes the computer. With no computer yet there is nowhere to put it.
      if (!home.target) return Promise.reject(new Error(`Send the words first; files can go once its ${BRAND.CLOUD_NAME} computer is up.`));
      return call<{ path: string }>("saveTempAttachment", { base64: args.data, filename: args.filename });
    },
    getImageDataUrl: (path: string) => (home.resting
      ? Promise.resolve({ dataUrl: "" })
      : call<{ dataUrl: string }>("getImageDataUrl", { path })),
    // A resting cloud home is never read live: its stream would wake it.
    onEvent: (listener: (event: AgentChatEventEnvelope) => void, _pin?: unknown, options?: { onResync?: () => void }) => {
      const hearHandedOn = () => {
        const pages = handedOnListeners.get(botId) ?? new Set();
        handedOnListeners.set(botId, pages.add(dropTakenBack));
        eventListeners += 1;
        return () => {
          eventListeners = Math.max(0, eventListeners - 1);
          if (eventListeners > 0) return;
          pages.delete(dropTakenBack);
          stopSettleQueued();
        };
      };
      if (home.resting || !home.target) {
        const stopResting = listenResting(botId, listener);
        if (!isWebClientMode()) return stopResting;
        const stopHandedOn = hearHandedOn();
        return () => { stopResting(); stopHandedOn(); };
      }
      // A project's CTO scout: its project runtime on the home pushes its chat's events.
      const stop = home.projectPin ? subscribePushed(home.projectPin, listener) : chatPush.subscribe(listener);
      // A message kept behind an earlier one shows as its queued bubble here too.
      const stopResting = listenResting(botId, listener);
      const stopHandedOn = hearHandedOn();
      if (options?.onResync) resyncs.set(listener, options.onResync);
      return () => {
        resyncs.delete(listener);
        stop();
        stopResting();
        stopHandedOn();
      };
    },
  } satisfies PartialAgentChatApi;
  const bound: Pick<MachineBoundAgentChatApi, "consumeQueuedByAccount" | "holdsSend" | "cancelHeldSend" | "retryHeldSends" | "refusedSends"> = {
    consumeQueuedByAccount: (sessionId: string) => {
      const count = queuedByAccount.get(sessionId) ?? 0;
      if (count > 1) queuedByAccount.set(sessionId, count - 1);
      else queuedByAccount.delete(sessionId);
      return count > 0;
    },
    // Words to a resting home are always held (this brain or the account's queue keeps them).
    holdsSend: (args) => home.resting && !hasFiles(args as Record<string, unknown>),
    cancelHeldSend: (messageId) => (heldNow.has(messageId) ? cancelHeld(messageId) : null),
    retryHeldSends,
    refusedSends: {
      get: () => refusedSends.get(botId) ?? NONE_REFUSED,
      subscribe: (listener) => {
        const heard = (changed: BotId, fresh: string[]) => {
          if (changed !== botId) return;
          // Their waiting bubbles go: the banner has the words now.
          if (fresh.length) dropTakenBack(fresh);
          listener();
        };
        refusedListeners.add(heard);
        const look = () => { if (!isWebClientMode()) void readBrainHeld(botId).catch(() => undefined); };
        look();
        const stopBots = subscribeBots(() => { if (brainKeeps.has(botId) || isBotSendQueued(botId)) look(); });
        return () => { refusedListeners.delete(heard); stopBots(); };
      },
      drop: (messageId) => {
        setRefusedSends(botId, (refusedSends.get(botId) ?? NONE_REFUSED).filter((entry) => entry.messageId !== messageId));
        if (isWebClientMode()) persistWebPendingStarts();
        else void window.ade.bots.call({ botId, method: "chat.cancelStart", args: { clientSendId: messageId } }, { machineId: THIS_MACHINE_ID })
          .catch((error: unknown) => console.warn("[bots] dropping a refused message failed", { botId, error }));
      },
    },
  };
  return Object.assign(api, bound) as PartialAgentChatApi as unknown as MachineBoundAgentChatApi;
}

/** The chats a scout started (its Activity), from its home. Never called while a cloud home rests. */
export async function listBotChildren(botId: BotId, target: BotMachineTarget): Promise<AgentChatSessionSummary[]> {
  const rows = await window.ade.bots.call<AgentChatSessionSummary[]>({ botId, method: "chat.listChildren", args: {} }, target);
  return Array.isArray(rows) ? rows : [];
}

/**
 * The CTO components' home bridge for a scout (`cto/ctoHomeBridge.tsx`):
 * memory, skills, routines and live state, all through `bots.call` to the
 * scout's home. Its chat events ride the pane's own event source
 * (`agentChat.onEvent`), so a scout page has one, however many parts listen.
 * Built only while the home is live: a resting cloud home is read from the
 * account instead, and an own computer that is off is not called.
 */
export function createBotCtoBridge(
  botId: BotId,
  target: BotMachineTarget,
  agentChat: MachineBoundAgentChatApi,
  key: string,
): CtoHomeBridge {
  const call = <T>(method: BotsCallMethod, args?: unknown): Promise<T> =>
    window.ade.bots.call<T>({ botId, method, ...(args === undefined ? {} : { args }) }, target);
  return {
    key: `bot:${botId}:${key}`,
    getMemory: () => call("getMemory"),
    updateNotes: (args) => call("updateNotes", args),
    updateOpenWork: (args) => call("updateOpenWork", args),
    recallArchivedNote: (args) => call("recallArchivedNote", args),
    searchMemoryArchive: (args) => call("searchMemoryArchive", args),
    getSkill: (args) => call("getSkill", args),
    writeSkill: (args) => call("writeSkill", args),
    deleteSkill: (args) => call("deleteSkill", args),
    undoLearned: (args) => call("undoLearned", args),
    tidyMemory: (args) => call("tidyMemory", args),
    previewSystemPrompt: () => call("previewSystemPrompt"),
    refreshContext: () => call("refreshContext"),
    getSummary: (args) => agentChat.getSummary(args, null as never),
    listEventWaits: (args) => agentChat.listEventWaits(args, null as never),
    cancelEventWait: (args) => agentChat.cancelEventWait(args, null as never),
    listScheduledWork: (args) => agentChat.listScheduledWork(args, null as never),
    setScheduledWorkItemPaused: (args) => agentChat.setScheduledWorkItemPaused(args, null as never),
    runScheduledWorkNow: (args) => agentChat.runScheduledWorkNow(args, null as never),
    cancelScheduledWork: (args) => agentChat.cancelScheduledWork(args, null as never),
    setScheduledWorkPaused: (args) => agentChat.setScheduledWorkPaused(args, null as never),
    listEventTriggers: async () => {
      const rows = await call<AutomationWebhookListEntry[]>("listEventTriggers");
      return Array.isArray(rows) ? rows : [];
    },
    setEventTriggerEnabled: (args) => call("setEventTriggerEnabled", args),
    testEventTrigger: (args) => call("testEventTrigger", args),
    deleteEventTrigger: (args) => call("deleteEventTrigger", args),
    onEvent: (listener) => agentChat.onEvent(listener),
  };
}
