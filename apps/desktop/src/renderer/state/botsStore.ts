import { useEffect, useSyncExternalStore } from "react";
import { botBadges, mainScoutNotes, parseBotGroups, projectMainScout, pruneBotGroups } from "../../shared/botRegistry";
import { BOT_ACTIVITY_MAX_CHARS, BOT_GROUPS_MAX, BOT_GROUPS_ROW_MAX_CHARS, BOT_GROUP_MEMBERS_MAX, BOT_PINS_MAX, isBotId, type BotGroup, type BotId, type BotProjectNote, type BotRegistryParse, type BotRegistryWrite, type BotStatus, type BotSummary } from "../../shared/types/bots";
import { registerAccountOwnedCache } from "./accountOwnedCaches";
import { accountReadStamp, isAccountReadCurrent } from "./accountScopedStorage";

/**
 * DAEX Scouts (`bot` in code): the account's scouts, the one copy every
 * screen reads (the Scouts tab and its badge, a scout's page, the project
 * start switch's CTO entry, the avatar's look lookups, the "@" menu).
 *
 * - Read through `window.ade.bots.list()` (account data, no pin) the first
 *   time something asks, then again on a `{ kind: "registry" }` event
 *   (debounced) and when the window gets focus. No poll, no timer at rest.
 * - A `{ kind: "status" }` event patches that one scout in place.
 * - Every scout keeps its object while nothing about it changed, so a status
 *   change re-renders the one row that shows it (`useBot(id)`), and the list
 *   of ids keeps its identity while no scout was added, removed or renamed
 *   into another place (`useBotIds()`).
 * - Account data from the account's other machines: dropped on a sign-out or
 *   a change of account (`registerAccountOwnedCache`), and an answer read
 *   under the previous account is thrown away. Memory only, so the hosted web
 *   client saves nothing.
 */

export type BotsLoadState = "idle" | "loading" | "ready" | "unavailable";

type Snapshot = {
  /** Live scouts, oldest first (the registry's order). */
  ids: readonly BotId[];
  byId: ReadonlyMap<BotId, BotSummary>;
  load: BotsLoadState;
  /** Why the last read failed (`unavailable`), for one plain line. */
  message: string | null;
  /** The two badge counts across every scout, for the top bar. */
  badges: { needsYou: number; unread: number };
  /** The account's pins (`bots.pins`), in order: scout ids and `chat:<machineKey>:<sessionId>`. */
  pins: readonly string[];
  /** The account's groups (`bots.groups`), in order. */
  groups: readonly BotGroup[];
  /** CTO ids that stand for another live CTO (`BotRegistryParse.merged`). */
  merged: Readonly<Record<BotId, BotId>>;
  /** Deleted scouts (`BotRegistryParse.deleted`): a project whose CTO is one has none. */
  deleted: BotRegistryParse["deleted"];
};

const EMPTY_MERGED: Readonly<Record<BotId, BotId>> = {};
const EMPTY_IDS: readonly BotId[] = [];
const EMPTY_DELETED: BotRegistryParse["deleted"] = [];
const EMPTY_PINS: readonly string[] = [];
const EMPTY_GROUPS: readonly BotGroup[] = [];
const REFRESH_DEBOUNCE_MS = 300;

let snapshot: Snapshot = {
  ids: EMPTY_IDS,
  byId: new Map(),
  load: "idle",
  message: null,
  badges: { needsYou: 0, unread: 0 },
  pins: EMPTY_PINS,
  groups: EMPTY_GROUPS,
  merged: EMPTY_MERGED,
  deleted: EMPTY_DELETED,
};
const listeners = new Set<() => void>();
let inFlight: Promise<void> | null = null;
let rereadQueued = false;
let appliedRefreshSeq = 0;
let subscribed = false;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
type QueuedSendEntry = {
  seq: number;
  sessionId: string | null;
  /** The raised hand (`needsYouMark`) the scout had when the message went. */
  needsYou: string | null;
  at: number;
};

const QUEUED_SEND_MAX_AGE_MS = 10 * 60_000;

/**
 * Sends kept by the account's queue for a resting DAEX Cloud scout: "on its
 * way" until a turn takes it (`working`, or the page sees the turn), its reply
 * comes, the scout asks for the person, or it moves.
 */
const queuedSends = new Map<BotId, QueuedSendEntry>();
/** Cloud scouts whose computer did not start: their message waits for a Retry or a Cancel, not for a computer. */
const failedStarts = new Set<BotId>();

/** Which raised hand this is: a new one is a new value. Null: it needs nobody. */
function needsYouMark(status: BotStatus | null | undefined): string | null {
  return status?.needsYou ? status.needsYouSince ?? "raised" : null;
}

function shouldClearQueuedSend(entry: QueuedSendEntry, bot: BotSummary | undefined, now = Date.now()): boolean {
  if (!bot) return true;
  if (bot.home?.kind !== "cloud") return true;
  if (bot.status?.working === true) return true;
  // A turn that failed at once (a missing sign-in) posts no reply and can end
  // between two status rows; the hand it raised says the message got there.
  const needsYou = needsYouMark(bot.status);
  if (needsYou && needsYou !== entry.needsYou) return true;
  const replySeq = bot.status?.lastReplySeq ?? 0;
  if (replySeq > entry.seq) return true;
  // A fresh cloud home starts its session counter at 1 even if the scout's
  // previous home had a higher lastReplySeq.
  if (entry.sessionId && bot.status?.sessionId && bot.status.sessionId !== entry.sessionId && replySeq > 0) return true;
  if (now - entry.at > QUEUED_SEND_MAX_AGE_MS) return true;
  return false;
}

function shouldClearFailedStart(bot: BotSummary | undefined): boolean {
  if (!bot) return true;
  if (bot.home?.kind !== "cloud") return true;
  if (bot.status?.working === true) return true;
  if (bot.home.machineKey && bot.status?.sessionId) return true;
  return false;
}

function botsApi(): Window["ade"]["bots"] | null {
  return typeof window === "undefined" ? null : window.ade?.bots ?? null;
}

function emit(next: Snapshot): void {
  snapshot = next;
  for (const listener of listeners) listener();
}

/**
 * What a working scout is doing, in one plain line (`BotStatus.activity`,
 * written by its home brain), or null when it says nothing (older data, or
 * it stopped working).
 */
export function botActivityLine(status: BotStatus | null | undefined): string | null {
  // Older builds write no `activity`; read it as null.
  const activity: unknown = status?.activity;
  if (typeof activity !== "string") return null;
  const line = activity.replace(/\s+/g, " ").trim();
  return line ? line.slice(0, BOT_ACTIVITY_MAX_CHARS) : null;
}

function sameStatus(a: BotStatus | null, b: BotStatus | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.homeDeviceId === b.homeDeviceId
    && a.sessionId === b.sessionId
    && a.lastReplySeq === b.lastReplySeq
    && a.lastReplyAt === b.lastReplyAt
    && a.needsYou === b.needsYou
    && a.needsYouSince === b.needsYouSince
    && a.working === b.working
    && botActivityLine(a) === botActivityLine(b)
    && a.updatedAt === b.updatedAt;
}

/** Same scout, same fields: the old object is kept so its row does not re-render. */
function sameBot(a: BotSummary, b: BotSummary): boolean {
  return a.name === b.name
    && a.kind === b.kind
    && a.look.animal === b.look.animal
    && a.look.color === b.look.color
    && (a.look.skin ?? "natural") === (b.look.skin ?? "natural")
    && a.personality === b.personality
    && a.createdAt === b.createdAt
    && a.muted === b.muted
    && a.readSeq === b.readSeq
    && sameStatus(a.status, b.status)
    && JSON.stringify(a.project) === JSON.stringify(b.project)
    && JSON.stringify(a.home) === JSON.stringify(b.home)
    && JSON.stringify(a.brain) === JSON.stringify(b.brain)
    && JSON.stringify(a.createdBy) === JSON.stringify(b.createdBy);
}

function countBadges(byId: ReadonlyMap<BotId, BotSummary>): Snapshot["badges"] {
  let needsYou = 0;
  let unread = 0;
  for (const bot of byId.values()) {
    const badges = botBadges(bot);
    if (badges.needsYou) needsYou += 1;
    if (badges.unread) unread += 1;
  }
  return needsYou === snapshot.badges.needsYou && unread === snapshot.badges.unread ? snapshot.badges : { needsYou, unread };
}

/**
 * A listed scout with the newest status known. Its home pushes a status at
 * once and writes the account row a little later, so a list read in between
 * still has the row before: it never takes back what the home already said.
 */
function withNewestStatus(held: BotSummary | undefined, bot: BotSummary): BotSummary {
  const known = held?.status;
  if (!known || !bot.status || known.homeDeviceId !== bot.status.homeDeviceId) return bot;
  return Date.parse(known.updatedAt) > Date.parse(bot.status.updatedAt) ? { ...bot, status: known } : bot;
}

/** The new list, keeping every unchanged scout's object and the ids array when the set and order held. */
function adopt(bots: readonly BotSummary[]): Pick<Snapshot, "ids" | "byId"> {
  const byId = new Map<BotId, BotSummary>();
  for (const listed of bots) {
    const held = snapshot.byId.get(listed.id);
    const bot = withNewestStatus(held, listed);
    byId.set(bot.id, held && sameBot(held, bot) ? held : bot);
  }
  const ids = bots.map((bot) => bot.id);
  const sameIds = ids.length === snapshot.ids.length && ids.every((id, index) => id === snapshot.ids[index]);
  return { ids: sameIds ? snapshot.ids : ids, byId };
}

async function read(): Promise<void> {
  const api = botsApi();
  if (!api) return;
  const stamp = accountReadStamp();
  if (snapshot.load === "idle") emit({ ...snapshot, load: "loading" });
  try {
    const result = await api.list();
    if (!isAccountReadCurrent(stamp)) return;
    if (!result.ok) {
      // Keep what is shown: a list that was read stays on screen.
      emit({ ...snapshot, load: snapshot.load === "ready" ? "ready" : "unavailable", message: result.message ?? null });
      return;
    }
    // Deleted ids stay taken. A listing that raced the tombstone write can
    // still contain the live row. Only the failed write itself may undo it.
    const deleted = result.value.deleted ?? EMPTY_DELETED;
    const reported = new Set(deleted.map((gone) => gone.id));
    const retained = snapshot.deleted.filter((gone) => !reported.has(gone.id));
    const hidden = new Set(retained.map((gone) => gone.id));
    const { ids, byId } = adopt(retained.length ? result.value.bots.filter((bot) => !hidden.has(bot.id)) : result.value.bots);
    const now = Date.now();
    for (const [id, entry] of queuedSends) {
      if (shouldClearQueuedSend(entry, byId.get(id), now)) queuedSends.delete(id);
    }
    for (const id of [...failedStarts]) {
      if (shouldClearFailedStart(byId.get(id))) failedStarts.delete(id);
    }
    const read = result.value.pins ?? EMPTY_PINS;
    const pins = samePins(read, snapshot.pins) ? snapshot.pins : read;
    const readGroups = result.value.groups ?? EMPTY_GROUPS;
    const groups = sameGroups(readGroups, snapshot.groups) ? snapshot.groups : readGroups;
    appliedRefreshSeq += 1;
    emit({ ids, byId, load: "ready", message: null, badges: countBadges(byId), pins, groups, merged: result.value.merged ?? EMPTY_MERGED, deleted: retained.length ? [...deleted, ...retained] : deleted });
  } catch (error) {
    if (!isAccountReadCurrent(stamp)) return;
    emit({ ...snapshot, load: snapshot.load === "ready" ? "ready" : "unavailable", message: error instanceof Error ? error.message : null });
  }
}

/** One read at a time; a request while one runs reads once more after it. */
function readNow(): Promise<void> {
  if (inFlight) {
    rereadQueued = true;
    return inFlight;
  }
  inFlight = read().finally(() => {
    inFlight = null;
    if (rereadQueued) {
      rereadQueued = false;
      void readNow();
    }
  });
  return inFlight;
}

function scheduleRead(): void {
  if (refreshTimer != null) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    void readNow();
  }, REFRESH_DEBOUNCE_MS);
}

function patchStatus(botId: BotId, status: BotStatus): void {
  const held = snapshot.byId.get(botId);
  if (!held || sameStatus(held.status, status)) return;
  const nextBot = { ...held, status };
  const byId = new Map(snapshot.byId);
  byId.set(botId, nextBot);
  const entry = queuedSends.get(botId);
  if (entry && shouldClearQueuedSend(entry, nextBot)) queuedSends.delete(botId);
  if (failedStarts.has(botId) && (status.working === true || Boolean(status.sessionId) || shouldClearFailedStart(nextBot))) {
    failedStarts.delete(botId);
  }
  emit({ ...snapshot, byId, badges: countBadges(byId) });
}

/** Starts the reads: the first read, the registry events, window focus. Idempotent. */
export function ensureBotsLoaded(): void {
  const api = botsApi();
  if (!api) return;
  if (!subscribed) {
    subscribed = true;
    api.onEvent((event) => {
      if (event.kind === "status") patchStatus(event.botId, event.status);
      else if (event.kind === "registry") scheduleRead();
    });
    window.addEventListener("focus", scheduleRead);
  }
  if (snapshot.load === "idle" && !inFlight) void readNow();
}

/** Read the registry again now (after a write this window made, or a Retry). */
export function refreshBots(options?: { joinPending?: boolean }): Promise<void> {
  const pending = inFlight;
  ensureBotsLoaded();
  // A cold ensure already started this read. Page mounts can also share a
  // pending read, while actual invalidations still queue a follow-up.
  if (inFlight && (!pending || options?.joinPending)) return inFlight;
  return readNow();
}

registerAccountOwnedCache("botsStore", () => {
  queuedSends.clear();
  failedStarts.clear();
  emit({ ids: EMPTY_IDS, byId: new Map(), load: "idle", message: null, badges: { needsYou: 0, unread: 0 }, pins: EMPTY_PINS, groups: EMPTY_GROUPS, merged: EMPTY_MERGED, deleted: EMPTY_DELETED });
  // A mounted screen reads the new account's scouts.
  if (listeners.size > 0) scheduleRead();
});

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function readSnapshot(): Snapshot {
  return snapshot;
}

/* ── Reads ── */

export function botsSnapshot(): Snapshot {
  return snapshot;
}

/** The scout whose own chat this is, as the list has it now. */
export function scoutOfChat(sessionId: string): BotId | null {
  for (const bot of snapshot.byId.values()) if (bot.status?.sessionId === sessionId) return bot.id;
  return null;
}

/** An account request can stall with no end of its own, and a chat waits on this one to open. */
const FIRST_READ_WAIT_MS = 3_000;

/**
 * The scout behind each scout's own chat, by chat id. When the scouts have not
 * been read yet it waits for that, for a short time: after it, a scout not known
 * yet is missing here, and its chat reads as any other until the next refresh.
 */
export async function scoutsByChatId(): Promise<ReadonlyMap<string, BotId>> {
  if (snapshot.load === "idle" || snapshot.load === "loading") {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([refreshBots(), new Promise<void>((resolve) => { timer = setTimeout(resolve, FIRST_READ_WAIT_MS); })]);
    clearTimeout(timer);
  }
  return new Map([...snapshot.byId.values()].flatMap((bot) => (
    bot.status?.sessionId ? [[bot.status.sessionId, bot.id] as const] : []
  )));
}

function formatScoutsLivingOnDeviceWarning(state: Snapshot, deviceId: string | null | undefined): string | null {
  const id = deviceId?.trim();
  if (!id) return null;
  let count = 0;
  for (const bot of state.byId.values()) {
    if (bot.home?.kind === "machine" && bot.home.deviceId?.trim() === id) count += 1;
  }
  if (count === 0) return null;
  return count === 1
    ? "1 scout lives on this computer and will pause until you move it."
    : `${count} scouts live on this computer and will pause until you move them.`;
}

/**
 * Scouts whose home is the computer identified by `deviceId`, plus a short
 * warning line for removal dialogs when at least one scout lives there.
 */
export function scoutsLivingOnDeviceWarning(deviceId: string | null | undefined): string | null {
  return formatScoutsLivingOnDeviceWarning(snapshot, deviceId);
}

/** Reactive variant that triggers registry loading on mount and updates when scouts load. */
export function useScoutsLivingOnDeviceWarning(deviceId: string | null | undefined): string | null {
  return useBotsSelector((state) => formatScoutsLivingOnDeviceWarning(state, deviceId));
}

export function subscribeBots(listener: () => void): () => void {
  ensureBotsLoaded();
  return subscribe(listener);
}

function useBotsSelector<T>(select: (state: Snapshot) => T): T {
  useEffect(() => {
    ensureBotsLoaded();
  }, []);
  return useSyncExternalStore(subscribe, () => select(readSnapshot()), () => select(readSnapshot()));
}

/** Every live scout's id, oldest first. Keeps its identity while the set and order hold. */
export function useBotIds(): readonly BotId[] {
  return useBotsSelector((state) => state.ids);
}

/**
 * The scouts the DAEX Scouts icon shows (up to `count`): the ones that need
 * the person first, then the newest. A string key (`animal:skin` joined by
 * `|`), so a surface showing it redraws only when those faces change, never on
 * a scout's activity. Empty when the person has none (or none is read yet).
 */
export function useBotFrontFacesKey(count = 3): string {
  return useBotsSelector((state) => {
    const scouts = [...state.byId.values()].filter((bot) => bot.kind === "bot");
    if (scouts.length === 0) return "";
    scouts.sort((left, right) => {
      const needs = Number(right.status?.needsYou === true) - Number(left.status?.needsYou === true);
      return needs || (right.createdAt < left.createdAt ? -1 : right.createdAt > left.createdAt ? 1 : 0);
    });
    return scouts.slice(0, count).map((bot) => `${bot.look.animal}:${bot.look.skin ?? "natural"}`).join("|");
  });
}

/** One scout, or null (unknown, deleted, or not read yet); a renamed repository's CTO by any of its ids. Keeps its identity while the scout is unchanged. */
export function useBot(botId: BotId | null | undefined): BotSummary | null {
  return useBotsSelector((state) => (botId ? state.byId.get(state.merged[botId] ?? botId) ?? null : null));
}

/**
 * The one live scout with this name, matched without case, as `askBot` picks
 * it from a name; null when none or several have it.
 */
export function useBotIdNamed(name: string | null | undefined): BotId | null {
  return useBotsSelector((state) => {
    const wanted = name?.trim().toLowerCase();
    if (!wanted) return null;
    let found: BotId | null = null;
    for (const bot of state.byId.values()) {
      if (bot.name.trim().toLowerCase() !== wanted) continue;
      if (found) return null;
      found = bot.id;
    }
    return found;
  });
}

/** A project's main scout (`projectMainScout`). Redraws only when the place changes hands or that scout changes. */
export function useProjectMainScout(project: BotProjectNote): { scout: BotSummary | null; ctoDeleted: boolean; none: boolean } {
  const key = useBotsSelector((state) => {
    if (!project || state.load !== "ready") return "";
    const main = projectMainScout({ bots: [...state.byId.values()], deleted: state.deleted }, project);
    return `${main.scout?.id ?? ""}|${main.ctoDeleted ? "deleted" : ""}|${main.none ? "none" : ""}`;
  });
  const [id, deleted, none] = key.split("|");
  return { scout: useBot(id || null), ctoDeleted: deleted === "deleted", none: none === "none" };
}

/** Makes a scout its project's main scout, or leaves the project with none. */
export async function setMainScout(bot: BotSummary, main: boolean): Promise<void> {
  const registry = { bots: [...snapshot.byId.values()], deleted: snapshot.deleted };
  for (const write of mainScoutNotes(registry, bot, main, new Date().toISOString())) await writeBotPart(write);
}

/**
 * Every live scout by id, for the one list that orders them (the rail).
 * A new map on any change; its unchanged scouts keep their objects, so a
 * memoised row re-renders only for its own scout.
 */
export function useBotsById(): ReadonlyMap<BotId, BotSummary> {
  return useBotsSelector((state) => state.byId);
}

export function useBotsLoad(): { load: BotsLoadState; message: string | null } {
  const load = useBotsSelector((state) => state.load);
  const message = useBotsSelector((state) => state.message);
  return { load, message };
}

/** The account's pins, in order (scouts that are gone already dropped). Keeps its identity while they hold. */
export function useBotPins(): readonly string[] {
  return useBotsSelector((state) => state.pins);
}

/** The account's groups, in order (scouts that are gone already dropped from members). Keeps its identity while they hold. */
export function useBotGroups(): readonly BotGroup[] {
  return useBotsSelector((state) => state.groups);
}

/** The scouts that need the person, and the scouts with an unread reply (muted ones never count as unread). */
export function useBotsBadges(): Snapshot["badges"] {
  return useBotsSelector((state) => state.badges);
}

/** Whether a send to this resting DAEX Cloud scout is on its way; read in a render that already follows the scout. */
export function isBotSendQueued(botId: BotId): boolean {
  return queuedSends.has(botId);
}

/** Whether a send to this resting DAEX Cloud scout is on its way (the account's queue kept it). */
export function useBotSendQueued(botId: BotId | null | undefined): boolean {
  const bot = useBot(botId);
  return Boolean(botId && bot && queuedSends.has(botId));
}

/* ── Writes ── */

/** Notes a send the account's queue kept for a resting cloud scout: "on its way" until its next reply. */
export function noteBotSendQueued(botId: BotId): void {
  const bot = snapshot.byId.get(botId);
  queuedSends.set(botId, {
    seq: bot?.status?.lastReplySeq ?? 0,
    sessionId: bot?.status?.sessionId ?? null,
    needsYou: needsYouMark(bot?.status),
    at: Date.now(),
  });
  if (!bot) return;
  // A new object for that scout only, so its page and row redraw "on its way".
  const byId = new Map(snapshot.byId);
  byId.set(botId, { ...bot });
  emit({ ...snapshot, byId });
}

/** Ends "on its way": a turn took the message, or the send failed before anything kept it. */
export function forgetBotSendQueued(botId: BotId): void {
  if (!queuedSends.delete(botId)) return;
  const bot = snapshot.byId.get(botId);
  if (!bot) return;
  const byId = new Map(snapshot.byId);
  byId.set(botId, { ...bot });
  emit({ ...snapshot, byId });
}

/** Whether this cloud scout's computer did not start, so its row does not say it still starts. */
export function isBotStartFailed(botId: BotId): boolean {
  return failedStarts.has(botId);
}

export function noteBotStartFailed(botId: BotId, failed: boolean): void {
  if (failedStarts.has(botId) === failed) return;
  if (failed) failedStarts.add(botId);
  else failedStarts.delete(botId);
  const bot = snapshot.byId.get(botId);
  if (!bot) return;
  const byId = new Map(snapshot.byId);
  byId.set(botId, { ...bot });
  emit({ ...snapshot, byId });
}

function noteBotDeleted(bot: BotSummary) {
  const byId = new Map(snapshot.byId);
  byId.delete(bot.id);
  const ids = snapshot.ids.filter((id) => id !== bot.id);
  const gone = { id: bot.id, deletedAt: new Date().toISOString(), project: bot.project };
  const deleted = [...snapshot.deleted.filter((entry) => entry.id !== bot.id), gone];
  emit({ ...snapshot, ids, byId, deleted, badges: countBadges(byId) });
  return gone;
}

/**
 * Writes one registry part. The change shows at once; a refused write puts
 * the old scout back and throws its sentence. The registry event confirms it.
 */
export async function writeBotPart(write: BotRegistryWrite): Promise<void> {
  const api = botsApi();
  if (!api) throw new Error("This build can't change scouts yet.");
  if (write.part === "home" || write.part === "deleted" || (write.part === "bot" && Boolean(write.value.deletedAt))) {
    queuedSends.delete(write.botId);
    failedStarts.delete(write.botId);
  }
  const held = snapshot.byId.get(write.botId) ?? null;
  const stamp = accountReadStamp();
  const refreshAtStart = appliedRefreshSeq;
  const next = held && applyWrite(held, write);
  const optimisticDeleted = held && next === "deleted" ? noteBotDeleted(held) : null;
  if (next && next !== "deleted") {
    const byId = new Map(snapshot.byId);
    byId.set(write.botId, next);
    emit({ ...snapshot, byId, badges: countBadges(byId) });
  }
  let result: Awaited<ReturnType<typeof api.registryWrite>> | undefined;
  try {
    result = await api.registryWrite(write);
    if (!result.ok) throw new Error(result.message ?? "Couldn't save.");
  } finally {
    // Roll back even if the bridge threw, but never undo a newer refresh or
    // status/field updates made by other events while this write was in flight.
    const failedHere = !result?.ok && isAccountReadCurrent(stamp);
    if (failedHere && held && result?.confirmedDeleted) {
      if (snapshot.byId.has(held.id)) noteBotDeleted(held);
    } else if (failedHere && held && next && optimisticDeleted) {
      if (snapshot.deleted.includes(optimisticDeleted) && !snapshot.byId.has(held.id)) {
        const byId = new Map(snapshot.byId);
        byId.set(held.id, held);
        const ids = snapshot.ids.includes(held.id) ? snapshot.ids : [...snapshot.ids, held.id];
        emit({ ...snapshot, ids, byId, deleted: snapshot.deleted.filter((gone) => gone.id !== held.id), badges: countBadges(byId) });
      }
    } else if (failedHere && held && next && next !== "deleted" && appliedRefreshSeq === refreshAtStart) {
      const current = snapshot.byId.get(held.id);
      const reverted = current ? revertFailedWrite(current, held, next, write) : null;
      if (reverted) {
        const byId = new Map(snapshot.byId);
        byId.set(held.id, reverted);
        emit({ ...snapshot, byId, badges: countBadges(byId) });
      }
    }
    if (failedHere && result && "rejected" in result) scheduleRead();
  }
}

/** Puts a scout this window just made into the list before the registry event's read lands. */
export function noteBotMade(bot: BotSummary): void {
  if (snapshot.byId.has(bot.id)) return;
  const byId = new Map(snapshot.byId);
  byId.set(bot.id, bot);
  emit({ ...snapshot, ids: [...snapshot.ids, bot.id], byId, load: "ready", badges: countBadges(byId) });
}

function samePins(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/**
 * Changes the account's pins (`bots.pins`, account data, no pin). Shown at
 * once; a refused write puts the old pins back and throws its sentence.
 * Pinned scouts that are gone are dropped on the way; a chat's pin stays
 * until it is unpinned or deleted here, since an offline machine's chats
 * are simply not listed.
 */
export async function updateBotPins(update: (ids: readonly string[]) => readonly string[]): Promise<void> {
  const api = botsApi();
  if (!api) throw new Error("This build can't pin yet.");
  const held = snapshot.pins;
  const next = [...new Set(update(held))].filter((id) => !isBotId(id) || snapshot.byId.has(id));
  if (samePins(next, held)) return;
  if (next.length > BOT_PINS_MAX && next.length > held.length) {
    throw new Error(`You can pin up to ${BOT_PINS_MAX}. Unpin one to pin another.`);
  }
  emit({ ...snapshot, pins: next });
  const result = await api.registryWrite({ part: "pins", value: { v: 1, ids: next.slice(0, BOT_PINS_MAX) } });
  if (!result.ok) {
    if (snapshot.pins === next) emit({ ...snapshot, pins: held });
    throw new Error(result.message ?? "Couldn't save the pin.");
  }
}

/** Pins one item (to the end of the pinned list) or unpins it. */
export function setBotPinned(id: string, pinned: boolean): Promise<void> {
  return updateBotPins((ids) => (pinned ? [...ids.filter((held) => held !== id), id] : ids.filter((held) => held !== id)));
}

function sameGroups(a: readonly BotGroup[], b: readonly BotGroup[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((group, index) => {
    const other = b[index];
    if (!other || group.id !== other.id || group.name !== other.name || (group.collapsed === true) !== (other.collapsed === true)) return false;
    return group.members.length === other.members.length && group.members.every((member, memberIndex) => member === other.members[memberIndex]);
  });
}

/**
 * Changes the account's groups (`bots.groups`, account data, no pin). Shown
 * at once; a refused write puts the old groups back and throws its sentence.
 * Gone scouts and unreadable entries are dropped on the way, the same rules
 * the registry read uses.
 */
export async function updateBotGroups(update: (groups: readonly BotGroup[]) => readonly BotGroup[]): Promise<void> {
  const api = botsApi();
  if (!api) throw new Error("This build can't change groups yet.");
  const held = snapshot.groups;
  const raw = update(held);
  if (raw === held) return;
  if (raw.length > BOT_GROUPS_MAX) {
    throw new Error(`You can have up to ${BOT_GROUPS_MAX} groups. Delete one to make another.`);
  }
  if (raw.some((group) => group.members.length > BOT_GROUP_MEMBERS_MAX)) {
    throw new Error(`A group can hold up to ${BOT_GROUP_MEMBERS_MAX} items. Remove one to add another.`);
  }
  const next = pruneBotGroups(parseBotGroups({ v: 1, groups: raw }), (id) => snapshot.byId.has(id));
  if (sameGroups(next, held)) return;
  const value = { v: 1 as const, groups: next };
  if (JSON.stringify(value).length > BOT_GROUPS_ROW_MAX_CHARS) {
    throw new Error("Your groups are too large to sync. Remove some items or groups and try again.");
  }
  emit({ ...snapshot, groups: next });
  const result = await api.registryWrite({ part: "groups", value });
  if (!result.ok) {
    if (snapshot.groups === next) emit({ ...snapshot, groups: held });
    throw new Error(result.message ?? "Couldn't save the group.");
  }
}

function writeFields(write: BotRegistryWrite): ReadonlyArray<keyof BotSummary> {
  switch (write.part) {
    case "bot":
      return [...(Object.keys(write.value) as Array<keyof BotSummary>), "deletedAt"];
    case "project":
      return ["project"];
    case "home":
      return ["home"];
    case "brain":
      return ["brain"];
    case "mute":
      return ["muted"];
    case "read":
      return ["readSeq"];
    case "status":
      return ["status"];
    default:
      return [];
  }
}

/**
 * Restore only the fields `write` optimistically changed that still hold `next`'s
 * values, preserving intervening `patchStatus` updates or concurrent edits to
 * other fields. Returns null when nothing owned by `write` remains to revert.
 */
function revertFailedWrite(
  current: BotSummary,
  held: BotSummary,
  next: BotSummary,
  write: BotRegistryWrite,
): BotSummary | null {
  if (current === next) return held;
  const reverted: Record<string, unknown> = { ...current };
  let changed = false;
  for (const field of writeFields(write)) {
    if (Object.is(current[field], next[field]) && !Object.is(current[field], held[field])) {
      reverted[field] = held[field];
      changed = true;
    }
  }
  return changed ? (reverted as BotSummary) : null;
}

function applyWrite(bot: BotSummary, write: BotRegistryWrite): BotSummary | "deleted" | null {
  switch (write.part) {
    case "bot":
      return write.value.deletedAt ? "deleted" : { ...bot, ...write.value, deletedAt: null };
    case "deleted":
      return "deleted";
    case "project":
      return { ...bot, project: write.value };
    case "home":
      return { ...bot, home: write.value };
    case "brain":
      return { ...bot, brain: write.value };
    case "mute":
      return { ...bot, muted: write.value };
    case "read":
      return write.value.seq === bot.readSeq ? null : { ...bot, readSeq: write.value.seq };
    case "status":
      return { ...bot, status: write.value };
    default:
      return null;
  }
}

/** Marks a scout's replies read up to its newest (`bots.read.<id>`), when it is opened. Writes only on a change. */
export function markBotRead(botId: BotId): void {
  const bot = snapshot.byId.get(botId);
  const seq = bot?.status?.lastReplySeq ?? 0;
  if (!bot || seq <= bot.readSeq) return;
  void writeBotPart({ part: "read", botId, value: { seq } }).catch(() => {
    // The badge stays until the next open; nothing else depends on it.
  });
}
