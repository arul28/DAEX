/**
 * Asks the person where one kind of device work runs, remembers it, and holds
 * every agent to it (`shared/devicePicks.ts`).
 *
 * One card per kind and per conversation: a helper's ask shows in the chat the
 * person talks to, and a second ask joins the open card. The card holds only
 * that kind of work: an agent that waited its short wait goes on with the rest
 * and is told the answer when it comes, also after its turn ended. Closing or
 * declining the card pauses requests for the current turn until the person
 * writes again or makes a choice.
 */
import { randomUUID } from "node:crypto";
import {
  APPLE_PLAN_ALWAYS_ALLOW_DECLINE_VALUE,
  APPLE_PLAN_ALWAYS_ALLOW_QUESTION_ID,
  APPLE_PLAN_ALWAYS_ALLOW_VALUE,
  applyPeerApproval,
  evaluateSavedPeerPick,
  parseSavedPickAtMs,
  type PeerAutoChecksDecision,
} from "../../../shared/machineChecksTrust";
import {
  APPLE_PLAN_CARD_METADATA_KEY,
  APPLE_PLAN_DEFAULT_SPEND_CAP_MIN_PER_DAY,
  APPLE_PLAN_OPTION_QUESTION_ID,
  APPLE_PLAN_REMEMBER_QUESTION_ID,
  APPLE_PLAN_REPLACED,
  APPLE_PLAN_SIM_MODEL_QUESTION_ID,
  APPLE_PLAN_SPEND_CONFIRM_QUESTION_ID,
  APPLE_PLAN_SPEND_CONFIRM_VALUE,
  APPLE_PLAN_UNPRICED,
  readApplePlanCard,
  type ApplePlanCardMetadata,
  type ApplePlanCardOption,
  type ApplePlanSimulatorModel,
} from "../../../shared/applePlan";
import type { AdeCardDevicePick, AdeCardPayload } from "../../../shared/adeCard";
import {
  CLOUD_PLACE_LABEL,
  DEVICE_PICK_CARD_VARIANT,
  DEVICE_PICK_KINDS,
  DEVICE_PICK_NOUN,
  DEVICE_PICK_QUESTION,
  DEVICE_PICK_SCOPE_LABEL,
  DEVICE_PICK_SCOPE_LINE,
  DEVICE_PLACE_CLOUD_IPHONE,
  DEVICE_PLACE_CLOUD_LINUX,
  DEVICE_PLACE_CLOUD_MAC,
  DEVICE_PLACE_EXPO_GO,
  DEVICE_PLACE_HERE,
  defaultDevicePickScope,
  devicePickCardId,
  devicePickPriceHolds,
  devicePickPriceWords,
  isDevicePickScope,
  machinePlace,
  normalizeDevicePlace,
  placeMachineKey,
  sameDevicePlace,
  type DevicePickAskArgs,
  type DevicePickAskResult,
  type DevicePickHold,
  type DevicePickKind,
  type DevicePickPanel,
  type DevicePickPlace,
  type DevicePickScope,
  type DevicePickSetArgs,
  type DevicePlaceId,
  type ResolvedDevicePick,
} from "../../../shared/devicePicks";
import { AdeExpectedError } from "../../../shared/expectedError";
import type { PendingInputRequest } from "../../../shared/types/chat";
import { simulatorModelQuestion } from "../apple/applePlanSimulatorLine";
import { firstAnswer, type CardRequestChatInput } from "../chat/chatCardRequest";
import type { ChatSetDeviceSourceArgs } from "../../../shared/types/deviceSources";
import type { DevicePickHost } from "../chat/agentChatService";
import type { DevicePickStore, DevicePickTarget } from "./devicePickStore";
import { IOS_SIMULATOR_INPUT } from "./devicePickActions";
import {
  devicePickClosedMessage,
  devicePickCoolingMessage,
  devicePickAutomationMessage,
  devicePickConflictMessage,
  devicePickMovedMessage,
  devicePickNoMessage,
  devicePickNowhereMessage,
  devicePickPickedMessage,
  devicePickSavedMessage,
  devicePickSettledMessage,
  devicePickWaitingMessage,
} from "./devicePickWords";

/** One place the card and the Change panel offer. `priceKey` is null when it is free. */
export type WherePlace = { place: DevicePlaceId; priceKey: string | null; option: ApplePlanCardOption };

/** How long a call waits on the card before the agent goes on with other work. */
const ASK_WAIT_MS = 25_000;
/** A session with no chat to tell (a tracked CLI) reads its answer from this wait, or runs the command again. */
const ASK_WAIT_UNTOLD_MS = 90_000;
/** A closed card stays closed this long, or until the person writes. */
const CLOSED_HOLD_MS = 2 * 60_000;
/** Free options older than this are looked up again before a pick is taken. */
const PLACES_FRESH_MS = 60_000;

type AskOutcome =
  | { state: "picked"; pick: ResolvedDevicePick }
  | { state: "waiting" | "no" | "closed"; message: string };

type DevicePickAsk = DevicePickTarget & {
  chatSessionId: string;
  places: WherePlace[];
  /** Reads the places again, past every cache. */
  reread: () => Promise<WherePlace[]>;
  reason?: string | null;
  notice?: string | null;
  waitMs?: number | null;
  /** Closing an optional Change card keeps the earlier wait alive. */
  change?: boolean;
  /** The command that carries on once the person picked. */
  resume?: ((place: string) => string) | null;
  /** The card's "Simulator: <model>" line, and what to do with its answer. */
  simulatorModel?: ApplePlanSimulatorModel | null;
  onAnswers?: ((picked: WherePlace, answers: Record<string, string[]>) => void) | null;
};

export type DevicePickServiceDeps = {
  store: DevicePickStore;
  /** A read-only recheck. Never launches work or wakes a Cloud machine. */
  recheckPeer?: (machineKey: string, kind: DevicePickKind) => Promise<PeerAutoChecksDecision>;
  /** Every place this kind of work can run now, ready or not. `fresh` skips every cache. */
  places: (target: DevicePickTarget, options: { fresh: boolean }) => Promise<WherePlace[]>;
  chats: {
    laneOf(chatSessionId: string): string | null;
    requestChatInput: CardRequestChatInput | null;
    /** Closes this kind's card that a restart left open with nobody behind it. */
    closeStaleCards(chatSessionId: string, kind: DevicePickKind): void;
    /** The chat's open device cards, also the ones a restart left with nobody behind them. */
    openCards(chatSessionId: string): PendingInputRequest[];
    /** The person's answer to an open card; null is their No. */
    answerCard(chatSessionId: string, itemId: string, answers: Record<string, string[]> | null): Promise<unknown>;
    /** False for a session with no chat (a tracked CLI): it can't be told later. */
    canTell(chatSessionId: string): boolean;
    /** A note for the agent's next turn, which starts by itself once the chat is idle. */
    tell(chatSessionId: string, note: string): void;
    /** A note for the agent's next turn, whenever that is. */
    note(chatSessionId: string, note: string): void;
    /** The chat's running turn, or null while it rests. */
    turnOf(chatSessionId: string): string | null;
    titleOf(chatSessionId: string): Promise<string | null>;
    isAutomationRun(chatSessionId: string): Promise<boolean>;
    postLine(chatSessionId: string, card: AdeCardPayload): Promise<void>;
    /** The newest line this chat shows for one kind, read from the chat itself. Null when it has none. */
    lastLine(chatSessionId: string, kind: DevicePickKind): AdeCardPayload | null;
    /** Persisted No / closed hold for this chat across restarts. */
    holdOf?(chatSessionId: string, kind: DevicePickKind): DevicePickHold | null;
    saveHold?(chatSessionId: string, kind: DevicePickKind, hold: DevicePickHold | null): void;
  };
  /** Saves a simulator model chosen on a restored card after a restart. */
  saveSimulatorModel?: ((line: ApplePlanSimulatorModel, modelId: string) => void) | null;
  /** Saves an explicit human opt-in to "Always allow checks on <computer> when it has room". */
  onAlwaysAllowChecks?: ((machineKey: string) => Promise<void> | void) | null;
  track?: ((action: "asked" | "picked" | "no" | "closed" | "changed" | "blocked", kind: DevicePickKind) => void) | null;
  warn: (event: string, data: Record<string, unknown>) => void;
  now?: () => number;
};

/** The person's pick, or their open answer, keeps this call from running. */
export class DevicePickRefusal extends AdeExpectedError {
  constructor(message: string, readonly code: "device_pick_waiting" | "device_pick_cooling" | "device_pick_no" | "device_pick_closed" | "device_pick_elsewhere") {
    super(message, "user");
  }
}

type Asker = { laneId: string | null; resume: DevicePickAsk["resume"]; waiting: number; turn: string | null; told: boolean };
type OpenAsk = {
  root: string;
  kind: DevicePickKind;
  places: WherePlace[];
  askers: Map<string, Asker>;
  result: Promise<AskOutcome>;
  /** Closes the open card as replaced when the person picked via Change or the tools pane. */
  close?: ((saved: ResolvedDevicePick) => void) | null;
};
/** `askers`: who asked, so a pick made after the card closed still reaches them. */
type Hold = DevicePickHold & { until: number; askers: Map<string, Asker> };

const isPaidCloudPlace = (place: DevicePlaceId): boolean =>
  sameDevicePlace(place, DEVICE_PLACE_CLOUD_IPHONE)
  || sameDevicePlace(place, DEVICE_PLACE_CLOUD_MAC)
  || sameDevicePlace(place, DEVICE_PLACE_CLOUD_LINUX);

export function createDevicePickService(deps: DevicePickServiceDeps) {
  const now = deps.now ?? Date.now;
  const { store, chats } = deps;
  const { approvedPeers } = store;
  const open = new Map<string, OpenAsk>();
  const holds = new Map<string, Hold>();
  /** The line each chat shows now, as last written. */
  const lines = new Map<string, AdeCardPayload | null>();
  /** Conversations whose person answered "ask for another place" and hasn't written since: not asked that again. */
  const settled = new Map<string, true>();
  /** Interactive chats that switched to a free place via chat direction, unpinning wider picks until a new explicit pick is saved. */
  const unpinned = new Map<string, true>();
  const keyOf = (root: string, kind: DevicePickKind) => `${root}\u0000${kind}`;
  const remember = <T>(map: Map<string, T>, key: string, value: T) => {
    map.delete(key);
    map.set(key, value);
    if (map.size > 400) map.delete(map.keys().next().value!);
  };
  const resolve = (target: DevicePickTarget): ResolvedDevicePick | null => {
    if (target.chatSessionId && unpinned.has(keyOf(store.rootOf(target.chatSessionId), target.kind))) return null;
    const pick = store.resolve(target);
    if (pick?.scope === "chat" && pick.chatPeers && !pick.price && pick.place !== DEVICE_PLACE_EXPO_GO) {
      // Dismissing a Change card keeps the previous job's destination intact.
      if (!target.chatSessionId || heldAnswer(store.rootOf(target.chatSessionId), target.kind)?.state !== "closed") return null;
    }
    return pick;
  };

  const persistHold = (root: string, kind: DevicePickKind, value: DevicePickHold | null): void => {
    try {
      chats.saveHold?.(root, kind, value);
    } catch (error) {
      deps.warn("device_pick.hold_save_failed", { root, kind, error: error instanceof Error ? error.message : String(error) });
    }
  };
  const setHold = (
    root: string, kind: DevicePickKind, state: Hold["state"], askers = new Map<string, Asker>(),
  ): void => {
    // Closing a requested retry is still no new answer. Never shorten the
    // earlier refusal to the temporary hold of an unanswered first card.
    if (state === "closed" && heldAnswer(root, kind)?.state === "no") state = "no";
    const until = state === "no" ? null : now() + CLOSED_HOLD_MS;
    remember(holds, keyOf(root, kind), { state, until: until ?? Number.POSITIVE_INFINITY, askers });
    persistHold(root, kind, { state, until });
  };
  const clearHold = (root: string, kind: DevicePickKind): void => {
    const had = holds.delete(keyOf(root, kind));
    if (had || chats.holdOf?.(root, kind)) persistHold(root, kind, null);
  };
  const heldAnswer = (root: string, kind: DevicePickKind): Hold | null => {
    const key = keyOf(root, kind);
    let known = holds.get(key) ?? null;
    if (!known) {
      const saved = chats.holdOf?.(root, kind) ?? null;
      if (!saved) return null;
      const until = saved.state === "no" ? Number.POSITIVE_INFINITY : (saved.until ?? 0);
      if (until <= now()) {
        persistHold(root, kind, null);
        return null;
      }
      known = { ...saved, until, askers: new Map() };
      remember(holds, key, known);
      return known;
    }
    if (known.until <= now()) {
      clearHold(root, kind);
      return null;
    }
    return known;
  };

  const heldOutcome = (kind: DevicePickKind, state: Hold["state"]): { state: Hold["state"]; message: string } =>
    ({ state, message: state === "no" ? devicePickNoMessage(kind) : devicePickClosedMessage(kind) });

  const cardFor = (ask: DevicePickAsk, places: readonly WherePlace[], notice: string | null, asker: { helper: boolean; name: string | null }): ApplePlanCardMetadata => {
    const available = store.scopesFor(ask);
    const scopes: DevicePickScope[] = available.includes("chat") ? ["chat"] : available;
    const wanted = defaultDevicePickScope();
    const defaultScope = scopes.includes(wanted) ? wanted : scopes[0]!;
    return {
      v: 1,
      planId: `where:${ask.kind}:${randomUUID()}`,
      // An app from before this card draws it as the plan's own card.
      intent: "preview",
      question: DEVICE_PICK_QUESTION[ask.kind],
      options: places.map((entry) => ({ ...entry.option, place: entry.place, ...(entry.priceKey ? { priceKey: entry.priceKey } : {}) })),
      canRemember: true,
      rememberScopeLabel: "Use this next time",
      defaultSpendCapMinutes: APPLE_PLAN_DEFAULT_SPEND_CAP_MIN_PER_DAY,
      ...(ask.simulatorModel ? { simulatorModel: ask.simulatorModel } : {}),
      where: {
        kind: ask.kind,
        askerChatId: ask.chatSessionId,
        ...(asker.name ? { askerName: asker.name } : {}),
        ...(asker.helper ? { helper: true } : {}),
        ...(ask.reason?.trim() ? { reason: ask.reason.trim().slice(0, 200) } : {}),
        ...(notice ? { notice } : {}),
        scopes,
        defaultScope,
      },
    };
  };

  const questionsFor = (card: ApplePlanCardMetadata): NonNullable<Parameters<CardRequestChatInput>[0]["questions"]> => {
    const model = simulatorModelQuestion(card);
    return [
      {
        id: APPLE_PLAN_OPTION_QUESTION_ID,
        header: "Where",
        question: card.question,
        allowsFreeform: false,
        options: card.options.filter((option) => !option.unavailable).map((option) => ({
          label: option.label,
          value: option.id,
          description: [option.subtitle, option.costKind === "credits" ? option.costBadge : null, option.eta].filter(Boolean).join(" · "),
          recommended: option.recommended,
        })),
      },
      ...(card.where!.scopes.length > 1 ? [{
        id: APPLE_PLAN_REMEMBER_QUESTION_ID,
        header: "Remember",
        question: "Use this next time",
        allowsFreeform: false,
        options: card.where!.scopes.map((scope) => ({
          label: DEVICE_PICK_SCOPE_LABEL[scope], value: scope, recommended: scope === card.where!.defaultScope,
        })),
      }] : []),
      ...(model ? [model] : []),
      ...(card.options.some((option) => option.requiresSpendConsent && !option.unavailable)
        ? [{
          id: APPLE_PLAN_SPEND_CONFIRM_QUESTION_ID,
          header: "Credits",
          question: "This place spends credits while it runs. Confirm its price.",
          allowsFreeform: false,
          options: [
            { label: "Spend credits here", value: APPLE_PLAN_SPEND_CONFIRM_VALUE },
            { label: "Don't spend credits", value: "no", recommended: true },
          ],
        }]
        : []),
      ...(card.where?.kind !== "mac" && card.options.some((option) => option.canAlwaysAllowChecks === true && !option.unavailable)
        ? [{
          id: APPLE_PLAN_ALWAYS_ALLOW_QUESTION_ID,
          header: "Always allow",
          question: "Always allow checks on this computer when it has room",
          allowsFreeform: false,
          options: [
            { label: "No, keep asking", value: APPLE_PLAN_ALWAYS_ALLOW_DECLINE_VALUE, recommended: true },
            { label: "Always allow when it has room", value: APPLE_PLAN_ALWAYS_ALLOW_VALUE },
          ],
        }]
        : []),
    ];
  };

  /** The scope an answer names. An older app says "once" for this chat, and "yes" for the card's own default. */
  const scopeOf = (answers: Record<string, string[]>, card: Pick<ApplePlanCardMetadata, "where">): DevicePickScope => {
    const said = firstAnswer(answers, APPLE_PLAN_REMEMBER_QUESTION_ID).trim().toLowerCase();
    if (isDevicePickScope(said) && card.where!.scopes.includes(said)) return said;
    return said === "once" && card.where!.scopes.includes("chat") ? "chat" : card.where!.defaultScope;
  };

  /**
   * Explicit opt-in only: NEVER inferred from plain Yes or "Everywhere",
   * NEVER allowed for Mac desktop/App Control or Cloud computers.
   * Shared by both live card submission and post-restart card recovery.
   */
  const persistAlwaysAllowOptIn = async (
    kind: DevicePickKind,
    option: ApplePlanCardOption,
    answers: Record<string, string[]>,
  ): Promise<void> => {
    if (
      kind !== "mac"
      && option.canAlwaysAllowChecks === true
      && option.machineKey
      && firstAnswer(answers, APPLE_PLAN_ALWAYS_ALLOW_QUESTION_ID).trim() === APPLE_PLAN_ALWAYS_ALLOW_VALUE
    ) {
      await deps.onAlwaysAllowChecks?.(option.machineKey);
    }
  };

  /** One card after another until the person answers: a changed price, or Check again, shows a fresh one. */
  const askPerson = async (ask: DevicePickAsk, entry: OpenAsk, requestChatInput: CardRequestChatInput): Promise<AskOutcome> => {
    const helper = entry.root !== ask.chatSessionId;
    chats.closeStaleCards(entry.root, ask.kind);
    const name = helper ? await chats.titleOf(ask.chatSessionId).catch(() => null) : null;
    let notice = ask.notice?.trim() || null;
    let readAt = now();
    for (;;) {
      const card = cardFor(ask, entry.places, notice, { helper, name });
      let picked: WherePlace | null = null;
      let externalPick: ResolvedDevicePick | null = null;
      let refresh: { places: WherePlace[]; notice: string | null } | null = null;
      const closer = new AbortController();
      entry.close = (saved) => {
        externalPick = saved;
        closer.abort(APPLE_PLAN_REPLACED);
      };
      let response: Awaited<ReturnType<CardRequestChatInput>>;
      try {
        response = await requestChatInput({
          chatSessionId: entry.root,
          title: card.question,
          body: card.question,
          blocking: false,
          signal: closer.signal,
          allowsFreeform: false,
          eventDescription: card.question,
          providerMetadata: { [APPLE_PLAN_CARD_METADATA_KEY]: card },
          questions: questionsFor(card),
          beforeAccept: async (answers) => {
            const id = firstAnswer(answers, APPLE_PLAN_OPTION_QUESTION_ID).trim();
            const chosen = entry.places.find((place) => place.option.id === id);
            if (!chosen) throw new Error("Pick one of the places.");
            if (id === "check-again") {
              refresh = { places: await ask.reread(), notice };
              return;
            }
            if (chosen.option.unavailable) throw new Error("Not ready yet. Tap Set it up.");
            if (chosen.option.requiresSpendConsent
              && firstAnswer(answers, APPLE_PLAN_SPEND_CONFIRM_QUESTION_ID).trim() !== APPLE_PLAN_SPEND_CONFIRM_VALUE) {
              throw new Error("Confirm the credit cost to continue.");
            }
            // A paid place is priced now, never from the card; a free one must still be there.
            if (chosen.priceKey || now() - readAt > PLACES_FRESH_MS) {
              const fresh = await ask.reread();
              const same = fresh.find((place) => sameDevicePlace(place.place, chosen.place));
              const gone = !same || Boolean(same.option.unavailable);
              if (gone || (chosen.priceKey !== same.priceKey && !devicePickPriceHolds(chosen.priceKey, same.priceKey))) {
                refresh = {
                  places: fresh,
                  notice: gone ? `${chosen.option.label} isn’t available now.` : `The price of ${chosen.option.label} changed.`,
                };
                // This card's prices are old: a new one takes its place.
                setTimeout(() => closer.abort(APPLE_PLAN_REPLACED), 0);
                throw new Error(refresh.notice!);
              }
              picked = same;
            } else picked = chosen;
            await persistAlwaysAllowOptIn(ask.kind, picked.option, answers);
            ask.onAnswers?.(picked, answers);
          },
        });
      } finally {
        entry.close = null;
      }
      if (externalPick) return { state: "picked", pick: externalPick };
      // DAEX is stopping: the card stays open, and its answer is saved after the restart.
      if (response.decision === "none") throw new Error("The chat closed before the card was answered.");
      const again = refresh as { places: WherePlace[]; notice: string | null } | null;
      if (again && response.decision !== "decline") {
        entry.places = again.places;
        notice = again.notice;
        readAt = now();
        continue;
      }
      const place = picked as WherePlace | null;
      if (!place || response.decision === "decline" || response.decision === "cancel") {
        return heldOutcome(ask.kind, response.decision === "decline" ? "no" : "closed");
      }
      const pick = savePick(ask, place, scopeOf(response.answers, card));
      noteUse(ask, pick, { fresh: true });
      return { state: "picked", pick };
    }
  };

  const savePick = (
    target: DevicePickTarget, place: { place: DevicePlaceId; option: { label: string }; priceKey: string | null }, scope: DevicePickScope,
  ): ResolvedDevicePick => {
    const pick = { place: place.place, label: place.option.label, price: place.priceKey };
    let saved: ResolvedDevicePick;
    try {
      saved = store.save(target, pick, scope, "plan-ask-card");
    } catch (error) {
      if (scope === "chat" || !store.scopesFor(target).includes("chat")) throw error;
      // The answer still holds for this chat when its wider home can't be written.
      deps.warn("device_pick.save_failed", { scope, error: error instanceof Error ? error.message : String(error) });
      saved = store.save(target, pick, "chat", "plan-ask-card");
    }
    if (target.chatSessionId) unpinned.delete(keyOf(store.rootOf(target.chatSessionId), target.kind));
    return saved;
  };

  const isPaidPick = (pick: ResolvedDevicePick | null | undefined): boolean =>
    Boolean(pick && (pick.price || isPaidCloudPlace(pick.place)));

  /** Finds a wider (lane/project/everywhere) paid Cloud pick for `target`, even behind a free `chatPeers` chat entry. */
  const widerPaidPickFor = (target: DevicePickTarget): ResolvedDevicePick | null => {
    const wider = store.resolve({ kind: target.kind, chatSessionId: null, laneId: target.laneId });
    return wider && isPaidPick(wider) ? wider : null;
  };

  const isAutomationRunSafe = (sessionId: string): Promise<boolean> =>
    chats.isAutomationRun(sessionId).catch((error: unknown) => {
      deps.warn("device_pick.is_automation_check_failed", {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return true;
    });

  /** Declining a card revokes any saved paid Cloud approval for this chat so lifting the hold on the next turn never silently spends credits. */
  const revokePaidPickOnNo = (root: string, kind: DevicePickKind): void => {
    const target = targetOf(root, kind);
    const current = store.resolve(target);
    let widerPaid: ResolvedDevicePick | null = null;
    if (current && isPaidPick(current)) {
      if (current.scope === "chat") store.clearChat(target);
    } else if (current?.scope === "chat" && current.chatPeers) {
      widerPaid = widerPaidPickFor(target);
      if (!widerPaid) return;
      store.clearChat(target);
    } else {
      return;
    }
    const afterClear = store.resolve(target);
    const fallback = afterClear && isPaidPick(afterClear) ? afterClear : widerPaid;
    if (fallback && isPaidPick(fallback)) {
      if (store.scopesFor(target).includes("chat")) {
        try {
          store.save(target, { place: fallback.place, label: fallback.label, price: null }, "chat", "device-picker");
        } catch (error) {
          deps.warn("device_pick.revoke_paid_failed", { root, kind, error: error instanceof Error ? error.message : String(error) });
        }
      } else {
        remember(unpinned, keyOf(root, kind), true);
      }
    }
  };

  /** Clears/unpins a conflicting saved pick for this chat when switching to a free place in an interactive chat. */
  const unpinPick = (target: DevicePickTarget & { chatSessionId: string }): void => {
    const root = store.rootOf(target.chatSessionId);
    const key = keyOf(root, target.kind);
    stopWait(key);
    if (store.resolve(target)?.scope === "chat") store.clearChat(target);
    if (store.resolve(target)) remember(unpinned, key, true);
  };

  /** Hands the answer to every asker that is no longer waiting on it. */
  const settle = (entry: OpenAsk, outcome: AskOutcome): void => {
    const key = keyOf(entry.root, entry.kind);
    open.delete(key);
    deps.track?.(outcome.state === "waiting" ? "closed" : outcome.state, entry.kind);
    if (outcome.state === "no") {
      stopWait(key);
      revokePaidPickOnNo(entry.root, entry.kind);
    }
    if (outcome.state === "no" || (outcome.state === "closed" && !cooling.has(key))) {
      setHold(entry.root, entry.kind, outcome.state, entry.askers);
    } else clearHold(entry.root, entry.kind);
    for (const [chatSessionId, asker] of entry.askers) {
      // Still waiting in the turn that asked: it reads the answer itself. A turn
      // the person stopped, or that ended, left its command with nobody to read it.
      if (asker.waiting > 0 && chats.turnOf(chatSessionId) === asker.turn) continue;
      if (asker.told || !chats.canTell(chatSessionId)) continue;
      asker.told = true;
      try {
        if (outcome.state === "picked") chats.tell(chatSessionId, devicePickPickedMessage(outcome.pick, entry.kind, asker.resume?.(outcome.pick.place) ?? null));
        else if (outcome.state === "no") chats.tell(chatSessionId, outcome.message);
        else if (outcome.state === "closed") chats.note(chatSessionId, outcome.message);
      } catch (error) {
        deps.warn("device_pick.tell_failed", { chatSessionId, error: error instanceof Error ? error.message : String(error) });
      }
    }
  };

  // A busy peer never holds an RPC or an agent turn open. Like a late card
  // answer, readiness wakes the owning chat. It never authorizes the command.
  // Retain only the planner command needed to resume, never a live RPC.
  type PeerWait = {
    root: string;
    pick: ResolvedDevicePick;
    askers: Map<string, { laneId: string | null; resume: string | null }>;
    timer?: ReturnType<typeof setTimeout>;
  };
  const cooling = new Map<string, PeerWait>();
  const probes = new Map<string, Promise<PeerAutoChecksDecision>>();
  const cancelledAt = new Map<string, number>();
  let generation = 0;
  let disposed = false;
  // Captured before the first async read. A Stop can arrive before there is
  // even a wait to cancel, including while the planner is gathering facts.
  const peerWaitGeneration = () => generation;
  const stopped = (id: string, root: string, kind: DevicePickKind, started: number) =>
    disposed || (cancelledAt.get(id) ?? 0) > started || (cancelledAt.get(root) ?? 0) > started
    || (cancelledAt.get(keyOf(root, kind)) ?? 0) > started;
  const stopWait = (key: string): void => {
    const wait = cooling.get(key);
    if (wait?.timer) clearTimeout(wait.timer);
    cooling.delete(key);
  };
  const cancelPeerWaits = (sessionId?: string): void => {
    if (sessionId) remember(cancelledAt, sessionId, ++generation);
    else disposed = true;
    for (const [key, wait] of cooling) {
      if (sessionId) wait.askers.delete(sessionId);
      if (!sessionId || wait.root === sessionId || !wait.askers.size) stopWait(key);
    }
  };
  const waitForRoom = (
    { chatSessionId, kind, laneId }: DevicePickTarget & { chatSessionId: string },
    pick: ResolvedDevicePick,
    notice: string,
    resume: string | null = null,
    started = generation,
  ): string => {
    const root = store.rootOf(chatSessionId);
    if (stopped(chatSessionId, root, kind, started)) {
      return "The request was stopped. Nothing ran. Do not restart it.";
    }
    const key = keyOf(root, kind);
    const machineKey = placeMachineKey(pick.place);
    const check = deps.recheckPeer;
    if (!check || !machineKey || !chats.canTell(chatSessionId)) return devicePickCoolingMessage(kind, pick.label, notice, false);
    const samePick = (current: ResolvedDevicePick | null) =>
      current && sameDevicePlace(current.place, pick.place) && current.at === pick.at && !current.price;
    if (!samePick(waitTarget({ chatSessionId, kind, laneId }, pick)) || heldAnswer(root, kind)?.state === "no") {
      return "The saved choice changed while checking this computer. Nothing ran. Do not retry the old choice.";
    }
    const pending = cooling.get(key);
    if (pending && !samePick(pending.pick)) stopWait(key);
    const existing = cooling.get(key);
    const wait: PeerWait = existing ?? { root, pick, askers: new Map() };
    const joining = wait.askers.get(chatSessionId);
    wait.askers.set(chatSessionId, { laneId, resume: resume ?? joining?.resume ?? null });
    if (joining) return `Already waiting for ${pick.label}. Nothing ran. No further update or picker is needed until the chat wakes.`;
    if (!existing) {
      cooling.set(key, wait);
      const current = () => {
        if (cooling.get(key) !== wait) return false;
        for (const [id, asker] of wait.askers) {
          if (!chats.canTell(id) || !samePick(waitTarget({ kind, chatSessionId: id, laneId: asker.laneId }, pick))) wait.askers.delete(id);
        }
        if (wait.askers.size && heldAnswer(root, kind)?.state !== "no" && (open.has(key) || !openCard(root, kind))) return true;
        stopWait(key);
        return false;
      };
      let unavailable = 0;
      const startedAt = now();
      const probeKey = keyOf(machineKey, kind);
      const recheck = async (delay: number): Promise<void> => {
        if (!current()) return;
        // Let a person considering alternatives finish. No rechecks or
        // wake-ups while deciding. Dismissing Change keeps the original pick.
        if (open.has(key)) return schedule(15_000);
        // Different conversations may be waiting on the same machine. Share
        // only the in-flight probe, never cache an authorization decision.
        let probe = probes.get(probeKey);
        if (!probe) {
          probe = check(machineKey, kind).finally(() => probes.delete(probeKey));
          probes.set(probeKey, probe);
        }
        const result = await probe.catch(() => null);
        const decision = result ? applyPeerApproval(result, pick, now()) : null;
        if (!current()) return;
        if (open.has(key)) return schedule(15_000);
        // A loaded Mac sometimes misses one health deadline. Don't mistake
        // this for readiness or ask for a decision after a transient timeout.
        unavailable = !decision || decision.reason === "health_unavailable" ? unavailable + 1 : 0;
        if (decision?.reason === "busy" || (unavailable > 0 && unavailable < 3)) {
          // Back off further for prolonged pressure such as low disk/battery.
          return schedule(now() - startedAt >= 10 * 60_000 ? 5 * 60_000 : Math.min(60_000, delay * 2));
        }
        stopWait(key);
        for (const [id, asker] of wait.askers) {
          try {
            chats.tell(id, decision?.allow
              ? `${pick.label} has room now. If the work is still wanted, continue the pending ${DEVICE_PICK_NOUN[kind]} with normal authorization. ${asker.resume ?? "Retry the same command on the saved computer."}`
              : `Couldn’t confirm that ${pick.label} is available and allowed. Nothing ran. Keep the saved pick and tell the person the check stopped. Don’t open the picker just because it was busy.`);
          } catch {
            deps.warn("device_pick.tell_failed", { chatSessionId: id, kind });
          }
        }
      };
      const schedule = (delay: number): void => {
        wait.timer = setTimeout(() => {
          void recheck(delay).catch(() => {
            if (cooling.get(key) === wait) stopWait(key);
            deps.warn("device_pick.peer_wait_failed", { kind });
          });
        }, delay);
        wait.timer.unref?.();
      };
      schedule(15_000);
    }
    return devicePickCoolingMessage(kind, pick.label, notice, true);
  };

  const ask = async (input: DevicePickAsk): Promise<AskOutcome> => {
    const started = generation;
    const unattended = await isAutomationRunSafe(input.chatSessionId);
    if (unattended || stopped(input.chatSessionId, store.rootOf(input.chatSessionId), input.kind, started)) {
      return { state: "closed", message: "No interactive request is active. Nothing ran." };
    }
    return askInteractive(input);
  };

  const askInteractive = async (input: DevicePickAsk): Promise<AskOutcome> => {
    const root = store.rootOf(input.chatSessionId);
    const key = keyOf(root, input.kind);
    const held = heldAnswer(root, input.kind);
    if (held) return heldOutcome(input.kind, held.state);
    const requestChatInput = chats.requestChatInput;
    if (!requestChatInput) return { state: "closed", message: devicePickClosedMessage(input.kind) };
    let entry = open.get(key);
    if (!entry && !input.places.some(({ option }) => !option.unavailable || option.setup?.length)) {
      return { state: "closed", message: devicePickNowhereMessage(input.kind) };
    }
    if (!entry) {
      if (!input.change) stopWait(key);
      const created: OpenAsk = { root, kind: input.kind, places: input.places, askers: new Map(), result: Promise.resolve({ state: "closed", message: "" }) };
      open.set(key, created);
      deps.track?.("asked", input.kind);
      created.result = askPerson(input, created, requestChatInput).then(
        (outcome) => {
          const wait = cooling.get(key);
          if (wait && outcome.state === "closed") {
            outcome = { state: "closed", message: `No change. Still waiting for ${wait.pick.label}. Don’t ask again.` };
          }
          settle(created, outcome);
          return outcome;
        },
        (error: unknown) => {
          open.delete(key);
          throw error;
        },
      );
      // A failed card is reported by whoever waits on it; with nobody waiting it is only logged.
      created.result.catch((error: unknown) => deps.warn("device_pick.ask_failed", { error: error instanceof Error ? error.message : String(error) }));
      entry = created;
    }
    const told = chats.canTell(input.chatSessionId);
    const asker = entry.askers.get(input.chatSessionId)
      ?? { laneId: input.laneId, resume: null, waiting: 0, turn: null, told: false };
    entry.askers.set(input.chatSessionId, asker);
    asker.resume = input.resume ?? asker.resume;
    asker.turn = chats.turnOf(input.chatSessionId);
    asker.waiting += 1;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const waitMs = Math.max(1_000, input.waitMs ?? (told ? ASK_WAIT_MS : ASK_WAIT_UNTOLD_MS));
      const outcome = await Promise.race([
        entry.result,
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), waitMs); }),
      ]);
      return outcome ?? { state: "waiting", message: devicePickWaitingMessage(input.kind, told) };
    } finally {
      if (timer) clearTimeout(timer);
      asker.waiting -= 1;
    }
  };

  const refusal = (outcome: Exclude<AskOutcome, { state: "picked" }>): DevicePickRefusal =>
    new DevicePickRefusal(outcome.message, `device_pick_${outcome.state}`);

  /**
   * May this chat's agent do `kind` work at `target`? Returns when it may,
   * throws a {@link DevicePickRefusal} when it may not. Cheap when nothing has
   * to be asked: a tap on this computer reads the saved pick and no more.
   */
  const authorize = async (input: DevicePickTarget & {
    target: DevicePlaceId;
    /** Friendly name for `target` (e.g. "Mac Studio") so the chat line never shows raw `machine:<hexkey>`. */
    targetLabel?: string | null;
    why?: string | null;
    /** The call starts something the person pays for. */
    paid?: boolean;
    /** What it uses is already running with the person's yes: only a pick of another place stops it. */
    approved?: boolean;
    /** Action name from the trusted dispatcher, never the caller's arguments. */
    peerAction?: string;
    /**
     * A saved or default "always allow" check of the person covers it.
     * Returning `{ allow: false, notice }` asks with that reason on the card
     * (e.g. when the target computer is busy or tight on memory).
     */
    alwaysAllowed?: (() => Promise<boolean | PeerAutoChecksDecision>) | null;
  }): Promise<{ picked: boolean }> => {
    const { kind, chatSessionId } = input;
    // A person's own terminal, or DAEX itself.
    if (!chatSessionId) return { picked: false };
    const started = generation;
    const target = normalizeDevicePlace(input.target, store.selfKey()) ?? input.target;
    const root = store.rootOf(chatSessionId);
    const key = keyOf(root, kind);
    // A helper can start in the same turn as the person's new choice.
    const held = heldAnswer(root, kind);
    const activeAsk = open.get(key) ?? null;
    const restoredCard = activeAsk ? null : openCard(root, kind);
    const pick = resolve(input);
    // A paid chat answer caps the price on that destination. A new free
    // job can still use this computer or a separately authorized peer.
    const matches = (choice: ResolvedDevicePick) => sameDevicePlace(choice.place, target);
    const grant = !input.paid && input.alwaysAllowed ? approvedPeers(input).find(matches) : null;
    // Expo Go on the person's phone is a preview; the work behind it stays where it is.
    // Closing a change card leaves the existing choice intact. Only that
    // same place can be reused without a new charge while the card is closed.
    const pinned = pick && pick.place !== DEVICE_PLACE_EXPO_GO && (!pick.chatPeers || matches(pick)) ? pick : null;
    const binding = held?.state !== "no" ? pinned ?? grant : null;
    const checkCurrent = () => {
      const current = resolve(input);
      if (stopped(chatSessionId, root, kind, started)
        || current?.at !== pick?.at || current?.place !== pick?.place || current?.price !== pick?.price
        || (grant && approvedPeers(input).find(matches)?.at !== grant.at)
        || heldAnswer(root, kind)?.state !== held?.state || open.has(key) || openCard(root, kind)) {
        throw new DevicePickRefusal("Device work stopped because the request or saved choice changed.", "device_pick_elsewhere");
      }
    };
    let cachedAlwaysAllowed: Awaited<ReturnType<NonNullable<typeof input.alwaysAllowed>>> | undefined;
    let savedSuperseded = false;
    let notice: string | null = null;
    if (!activeAsk && !restoredCard) {
      if (binding && sameDevicePlace(binding.place, target) && !input.paid) {
        if (input.alwaysAllowed && !input.approved) {
          const decision = await input.alwaysAllowed();
          checkCurrent();
          cachedAlwaysAllowed = decision;
          const decisionObj = applyPeerApproval(typeof decision === "boolean" ? { allow: decision } : decision, binding, now());
          if (!decisionObj.ownershipFailed && kind === "ios" && input.peerAction && IOS_SIMULATOR_INPUT.has(input.peerAction)
            && !binding.price && placeMachineKey(target) && (decisionObj.allow || decisionObj.reason === "busy")) {
            // Only load can be ignored for input on a chosen personal Mac.
            // Recheck after the asynchronous probe. A tap must not consume a
            // pending wake for an actual launch on this same computer.
            if (!cooling.has(key)) noteUse(input, binding);
            return { picked: true };
          }
          const savedEval = evaluateSavedPeerPick({
            decision: decisionObj,
            savedAtMs: binding === grant ? 0 : parseSavedPickAtMs(binding.at),
            nowMs: now(),
            machineName: input.targetLabel?.trim() || binding.label || CLOUD_PLACE_LABEL[target] || target,
          });
          if (savedEval.waitForRoom) {
            if (await isAutomationRunSafe(chatSessionId)) {
              throw new DevicePickRefusal(savedEval.notice, "device_pick_cooling");
            }
            const message = waitForRoom({ kind, chatSessionId, laneId: input.laneId }, binding, savedEval.notice, null, started);
            throw new DevicePickRefusal(message, "device_pick_cooling");
          }
          if (!savedEval.reuse) {
            savedSuperseded = true;
            if (savedEval.notice) notice = savedEval.notice;
          } else {
            noteUse(input, binding);
            return { picked: true };
          }
        } else if (!input.approved && placeMachineKey(target) && parseSavedPickAtMs(binding.at) === 0) {
          // A route without a recorded approval time is only a destination.
          savedSuperseded = true;
        } else {
          noteUse(input, binding);
          return { picked: true };
        }
      }
      if (!held && !binding && (input.approved || sameDevicePlace(target, DEVICE_PLACE_HERE))) return { picked: false };
    }
    if (held) throw refusal(heldOutcome(kind, held.state));
    if (restoredCard) throw refusal({ state: "waiting", message: devicePickWaitingMessage(kind, chats.canTell(chatSessionId)) });
    if (!activeAsk && binding && !sameDevicePlace(binding.place, target)) {
      deps.track?.("blocked", kind);
      throw new DevicePickRefusal(devicePickConflictMessage(binding, kind, chats.canTell(chatSessionId)), "device_pick_elsewhere");
    }
    const automation = await isAutomationRunSafe(chatSessionId);
    if (!activeAsk && input.alwaysAllowed) {
      const decision = cachedAlwaysAllowed !== undefined ? cachedAlwaysAllowed : await input.alwaysAllowed();
      checkCurrent();
      const allowed = typeof decision === "boolean" ? decision : decision.allow === true;
      if (allowed) {
        if (!cooling.has(key) || !input.peerAction || !IOS_SIMULATOR_INPUT.has(input.peerAction)) {
          noteUse(input, binding ?? { place: target, label: input.targetLabel?.trim() || CLOUD_PLACE_LABEL[target] || target, scope: null });
        }
        return { picked: Boolean(binding) };
      }
      // A launch can itself make the Mac busy. Only the dispatcher's fresh,
      // ownership-checked load-only result permits continuing simulator input.
      if (!binding && !input.paid && typeof decision === "object" && decision.reason === "busy" && !decision.ownershipFailed) {
        const route = lastAutomaticPeer(input);
        if (route && sameDevicePlace(route.place, target)) {
          if (kind === "ios" && input.peerAction && IOS_SIMULATOR_INPUT.has(input.peerAction)) return { picked: false };
          if (automation) throw new DevicePickRefusal(`${route.label} is busy. Nothing ran.`, "device_pick_cooling");
          const message = waitForRoom({ kind, chatSessionId, laneId: input.laneId }, route,
            decision.notice || `${route.label} is busy.`, null, started);
          throw new DevicePickRefusal(message, "device_pick_cooling");
        }
      }
      if (typeof decision === "object" && decision.notice?.trim()) {
        notice = decision.notice.trim();
      }
    }

    let places = activeAsk?.places ?? null;
    if (!activeAsk && binding && !savedSuperseded) {
      // Its yes covers a restart, as long as the place is there at no higher price.
      places = await deps.places(input, { fresh: true });
      checkCurrent();
      const current = places.find((entry) => sameDevicePlace(entry.place, target));
      if (!current || current.option.unavailable) notice = `${binding.label} isn’t available now${current?.option.unavailable ? ` (${current.option.unavailable.toLowerCase()})` : ""}.`;
      // A switch in the tools pane names a place, never its price.
      else if (!priceHolds(binding, current)) notice = binding.price ? `The price of ${binding.label} changed.` : null;
      else {
        noteUse(input, { ...binding, price: current.priceKey });
        return { picked: true };
      }
    }
    if (automation) throw new DevicePickRefusal("Device work needs a person's choice or approval. Nothing ran.", "device_pick_closed");
    places ??= await deps.places(input, { fresh: false });
    if (!activeAsk && !open.has(key)) checkCurrent();
    const outcome = await askInteractive({
      ...input,
      chatSessionId,
      places: highlighted(places, target),
      reread: async () => highlighted(await deps.places(input, { fresh: true }), target),
      reason: input.why ?? null,
      notice,
    });
    if (outcome.state !== "picked") throw refusal(outcome);
    if (stopped(chatSessionId, root, kind, started)) {
      throw new DevicePickRefusal("Device work was stopped. The choice was kept for next time.", "device_pick_elsewhere");
    }
    noteUse(input, outcome.pick);
    if (!sameDevicePlace(outcome.pick.place, target)) throw new DevicePickRefusal(devicePickConflictMessage(outcome.pick, kind, chats.canTell(chatSessionId)), "device_pick_elsewhere");
    return { picked: true };
  };

  const priceHolds = (pick: Pick<ResolvedDevicePick, "price">, current: WherePlace): boolean =>
    current.priceKey === null || (current.priceKey !== APPLE_PLAN_UNPRICED && devicePickPriceHolds(pick.price, current.priceKey));

  /** The place the agent aimed at is the highlighted one, when it can be used. */
  const highlighted = (places: readonly WherePlace[], target: DevicePlaceId | null): WherePlace[] => {
    const aimed = target ? places.find((entry) => sameDevicePlace(entry.place, target) && !entry.option.unavailable) : null;
    return aimed ? places.map((entry) => ({ ...entry, option: { ...entry.option, recommended: entry === aimed } })) : [...places];
  };

  /** The usable place an agent names in `--recommend`: by its name, by `here`, or by `cloud`. A wrong name is refused with the right ones. */
  const recommendedPlace = (places: readonly WherePlace[], wanted: string): DevicePlaceId => {
    const word = wanted.trim().toLowerCase();
    const usable = places.filter((entry) => !entry.option.unavailable && entry.option.id !== "check-again");
    const exact = usable.find((entry) => entry.place.toLowerCase() === word);
    if (exact) return exact.place;
    const named = usable.filter((entry) => entry.option.label.toLowerCase() === word);
    if (named.length > 1) throw new AdeExpectedError(`More than one place is called ${named[0]!.option.label}. Use one of these with --recommend: ${named.map((entry) => entry.place).join(", ")}.`, "user");
    const found = named[0] ?? (word === "cloud" ? usable.find((entry) => entry.place.startsWith("cloud-")) : undefined);
    if (found) return found.place;
    const names = usable.map((entry) => entry.option.label).join(", ");
    throw new AdeExpectedError(`--recommend takes a place this work can run now${names ? `: ${names}` : ", and there is none"}.`, "user");
  };

  const lineOf = (chatSessionId: string, kind: DevicePickKind): AdeCardPayload | null => {
    const key = keyOf(chatSessionId, kind);
    if (!lines.has(key)) remember(lines, key, chats.lastLine(chatSessionId, kind));
    return lines.get(key) ?? null;
  };

  // The root's last free automatic route survives restarts and is shared by
  // helpers. It identifies a host for load checks only, never a consent grant.
  const lastAutomaticPeer = ({ chatSessionId, kind }: DevicePickTarget): ResolvedDevicePick | null => {
    if (!chatSessionId) return null;
    const used = lineOf(store.rootOf(chatSessionId), kind)?.devicePick;
    if (!used || used.scope != null || used.past || used.price || !placeMachineKey(used.place)) return null;
    return { place: used.place, label: used.label, scope: "chat", at: new Date(0).toISOString() };
  };
  const waitTarget = (target: DevicePickTarget, requested: ResolvedDevicePick) => {
    const route = resolve(target);
    if (route && !route.chatPeers) return route;
    return approvedPeers(target).find((grant) => sameDevicePlace(grant.place, requested.place) && grant.at === requested.at)
      ?? lastAutomaticPeer(target);
  };

  const writeLine = (cardId: string, pick: AdeCardDevicePick): AdeCardPayload => {
    const title = `${DEVICE_PICK_NOUN[pick.kind]} ${pick.past ? "ran" : "runs"} on ${pick.label}`;
    const said = pick.past ? null : pick.next ? `next time ${pick.next.label}` : pick.scope ? DEVICE_PICK_SCOPE_LINE[pick.scope] : null;
    return {
      cardId,
      variant: DEVICE_PICK_CARD_VARIANT,
      state: "terminal",
      title,
      subtitle: [said, pick.past ? null : pick.price].filter(Boolean).join(" · ") || null,
      fallbackText: [title, said].filter(Boolean).join(", "),
      devicePick: pick,
    };
  };

  /**
   * The small line in the chat: "iPhone work runs on Mac Studio", only when
   * the work could have run elsewhere. The same place again writes nothing. A
   * new place gets a new line where the chat is now and the old line becomes a
   * record; `inPlace` (the line's own Change panel) rewrites the line instead.
   * `fresh`: the person just answered a card, so its answer always shows here.
   */
  const noteUse = (
    target: DevicePickTarget,
    used: { place: DevicePlaceId; label: string; price?: string | null; scope: DevicePickScope | null },
    how: { inPlace?: boolean; fresh?: boolean; next?: AdeCardDevicePick["next"] } = {},
  ): void => {
    if (!target.chatSessionId) return;
    const { kind } = target;
    const waitKey = keyOf(store.rootOf(target.chatSessionId), kind);
    const pending = cooling.get(waitKey);
    if (pending && !how.next) {
      pending.askers.delete(target.chatSessionId);
      if (!pending.askers.size || !sameDevicePlace(pending.pick.place, used.place)) stopWait(waitKey);
    }
    const price = devicePickPriceWords(used.price);
    const machineKey = sameDevicePlace(used.place, DEVICE_PLACE_HERE) ? store.selfKey() : placeMachineKey(used.place);
    const pick: AdeCardDevicePick = {
      kind, place: used.place, label: used.label, scope: used.scope,
      ...(machineKey ? { machineKey } : {}),
      ...(sameDevicePlace(used.place, DEVICE_PLACE_HERE) ? { platform: process.platform } : {}),
      ...(price ? { price } : {}),
      ...(how.next ? { next: how.next } : {}),
    };
    for (const id of new Set([target.chatSessionId, store.rootOf(target.chatSessionId)])) {
      const before = lineOf(id, kind);
      const was = before?.devicePick ?? null;
      const samePlace = was != null && sameDevicePlace(was.place, pick.place);
      if (samePlace && !how.next && !how.fresh && was.scope === pick.scope && (was.price ?? null) === (price ?? null)) continue;
      const key = keyOf(id, kind);
      const line = writeLine(before && !how.fresh && (how.inPlace || samePlace) ? before.cardId : devicePickCardId(kind, now()), pick);
      const record = before && was && before.cardId !== line.cardId
        ? writeLine(before.cardId, { ...was, next: null, past: true }) : null;
      remember(lines, key, line);
      void (async () => {
        if (record) await chats.postLine(id, record);
        if (lines.get(key) === line) await chats.postLine(id, line);
      })().catch((error: unknown) => {
        if (lines.get(key) === line) lines.delete(key);
        deps.warn("device_pick.line_failed", { error: error instanceof Error ? error.message : String(error) });
      });
    }
  };

  const panelPlace = (entry: WherePlace): DevicePickPlace => ({
    id: entry.place,
    label: entry.option.label,
    subtitle: entry.option.subtitle,
    costKind: entry.priceKey ? "credits" : "free",
    costBadge: entry.option.costBadge,
    requiresSpendConsent: entry.option.requiresSpendConsent,
    ...(entry.priceKey ? { price: entry.priceKey } : {}),
    ...(entry.option.recommended ? { recommended: true } : {}),
    ...(entry.option.unavailable ? { unavailable: entry.option.unavailable } : {}),
    ...(entry.option.unavailable && entry.option.setup?.length ? { setup: entry.option.setup } : {}),
    ...(entry.option.machineKey ? { machineKey: entry.option.machineKey } : {}),
    ...(entry.option.platform ? { platform: entry.option.platform } : {}),
  });

  const targetOf = (sessionId: string, kind: DevicePickKind): DevicePickTarget & { chatSessionId: string } =>
    ({ kind, chatSessionId: sessionId, laneId: chats.laneOf(sessionId) });

  /** Where the last line said the work ran, for a chat with no pick yet. */
  const lastUsed = (sessionId: string, kind: DevicePickKind): { place: string; label: string } | null => {
    const used = (lineOf(sessionId, kind) ?? lineOf(store.rootOf(sessionId), kind))?.devicePick;
    return used ? { place: used.place, label: used.label } : null;
  };

  const panel = async (sessionId: string, kind: DevicePickKind): Promise<DevicePickPanel> => {
    const target = targetOf(sessionId, kind);
    const places = await deps.places(target, { fresh: false });
    const pick = unpinned.has(keyOf(store.rootOf(sessionId), kind)) ? null : store.resolve(target);
    const used = pick?.chatPeers ? lastUsed(sessionId, kind) ?? pick : pick ?? lastUsed(sessionId, kind);
    const scopes = store.scopesFor(target);
    const wanted = defaultDevicePickScope();
    return {
      sessionId,
      kind,
      question: DEVICE_PICK_QUESTION[kind],
      current: used ? { place: used.place, label: used.label, scope: pick?.scope ?? null } : null,
      places: places.filter((entry) => entry.option.id !== "check-again").map(panelPlace),
      scopes,
      defaultScope: pick?.scope ?? (scopes.includes(wanted) ? wanted : scopes[0]!),
    };
  };

  /** The Change panel's Save. The caller made sure a person clicked it. */
  const set = async (args: DevicePickSetArgs): Promise<DevicePickPanel> => {
    const target = targetOf(args.sessionId, args.kind);
    const places = await deps.places(target, { fresh: true });
    const wanted = normalizeDevicePlace(args.place, store.selfKey()) ?? args.place;
    const chosen = places.find((entry) => sameDevicePlace(entry.place, wanted));
    if (!chosen || chosen.option.unavailable) {
      throw new AdeExpectedError(`${chosen?.option.label ?? "That place"} isn’t available now${chosen?.option.unavailable ? `: ${chosen.option.unavailable.toLowerCase()}` : ""}.`, "user");
    }
    if (chosen.option.requiresSpendConsent && args.confirmedPrice !== chosen.priceKey && !devicePickPriceHolds(args.confirmedPrice, chosen.priceKey)) {
      throw new AdeExpectedError(args.confirmedPrice ? `The price of ${chosen.option.label} changed to ${chosen.option.costBadge}. Look again before you pick it.` : "Confirm the credit cost to continue.", "user");
    }
    const root = store.rootOf(args.sessionId);
    const key = keyOf(root, args.kind);
    const pick = { place: chosen.place, label: chosen.option.label, price: chosen.priceKey };
    const savedBefore = unpinned.has(key) ? null : store.resolve(target);
    const before = savedBefore?.chatPeers
      ? lastUsed(args.sessionId, args.kind) ?? savedBefore
      : savedBefore ?? lastUsed(args.sessionId, args.kind);
    if (args.when === "next" && args.scope !== "chat") {
      // This chat stays where it is; what starts next follows the new pick.
      const scopes = store.scopesFor(target);
      if (!scopes.includes(args.scope) || (before && !scopes.includes("chat"))) {
        throw new AdeExpectedError("This session can’t keep a separate pick from its lane or project. Choose Switch now instead.", "user");
      }
      store.save(target, pick, args.scope, "device-picker", { keepChat: true });
      if (before && !savedBefore?.chatPeers) {
        store.save(target, { place: before.place, label: before.label, price: savedBefore?.price ?? null }, "chat", "device-picker", { preservePickAt: savedBefore?.at });
      }
      // Changing a future default keeps this chat's refusal in force.
      if (heldAnswer(root, args.kind)?.state !== "no") clearHold(root, args.kind);
      const stays = savedBefore?.chatPeers && before ? { ...before, scope: "chat" as const } : resolve(target);
      if (stays) noteUse(target, stays, { inPlace: true, ...(before ? { next: { label: pick.label, scope: args.scope } } : {}) });
      deps.track?.("changed", args.kind);
      return await panel(args.sessionId, args.kind);
    }
    const held = heldAnswer(root, args.kind);
    // An open card asks this same question: this is its answer.
    const card = openCard(root, args.kind);
    if (card?.card.options.some((option) => option.id === chosen.option.id && !option.unavailable)) {
      await chats.answerCard(root, card.itemId, answersFor(chosen.option, args.scope));
      unpinned.delete(key);
      clearHold(root, args.kind);
    } else {
      const saved = store.save(target, pick, args.scope, "device-picker");
      unpinned.delete(key);
      clearHold(root, args.kind);
      noteUse(target, saved, { inPlace: true });
      const active = open.get(key);
      if (active?.close) {
        active.close(saved);
      } else {
        if (card) chats.closeStaleCards(root, args.kind);
        if (held && !before) tellAskers(held, saved, args.kind);
        else if (!before || !sameDevicePlace(before.place, saved.place)) tellMoved(args.sessionId, args.kind, saved);
      }
    }
    deps.track?.("changed", args.kind);
    return await panel(args.sessionId, args.kind);
  };

  /** The card closed with no answer, and this is it: whoever asked carries on. */
  const tellAskers = (held: Hold, saved: ResolvedDevicePick, kind: DevicePickKind): void => {
    for (const [id, asker] of held.askers) if (chats.canTell(id)) chats.tell(id, devicePickPickedMessage(saved, kind, asker.resume?.(saved.place) ?? null));
  };

  /** `daex devices ask`: the saved pick, or a card. `change` asks for another place, once until the person writes. */
  const askNow = async ({ sessionId, kind, change, why, recommend }: DevicePickAskArgs): Promise<DevicePickAskResult> => {
    const target = targetOf(sessionId, kind);
    const root = store.rootOf(sessionId);
    const key = keyOf(root, kind);
    const held = heldAnswer(root, kind);
    const previous = held?.state === "no" || unpinned.has(key) ? null : store.resolve(target);
    const before = previous?.chatPeers && recommend && !change ? null : previous;
    const answer = (pick: ResolvedDevicePick, message: string): DevicePickAskResult =>
      ({ state: "picked", message, pick: { place: pick.place, label: pick.label, scope: pick.scope } });
    if (before && !change) return answer(before, devicePickSavedMessage(before, kind, chats.canTell(sessionId)));
    if (held) return heldOutcome(kind, held.state);
    if (before && !why?.trim()) throw new AdeExpectedError(`Say why ${before.label} can't do it: --why "<reason>".`, "user");
    if (before && settled.has(key)) return answer(before, devicePickSettledMessage(before, kind));
    const places = await deps.places(target, { fresh: true });
    const suggested = recommend ? recommendedPlace(places, recommend) : null;
    if (suggested && !change) {
      const known = approvedPeers(target).find((peer) => sameDevicePlace(peer.place, suggested))
        ?? (previous && sameDevicePlace(previous.place, suggested) ? previous : null);
      const offered = places.find((entry) => sameDevicePlace(entry.place, suggested));
      if (known && offered && priceHolds(known, offered)) {
        return answer(known, devicePickSavedMessage(known, kind, false));
      }
    }
    const outcome = await ask({
      ...target,
      change,
      places: highlighted(places, suggested),
      reread: async () => highlighted(await deps.places(target, { fresh: true }), suggested),
      reason: why ?? null,
      notice: before ? `${before.label} is your pick now.` : null,
    });
    if (before && outcome.state === "picked") remember(settled, key, true);
    return outcome.state === "picked" ? answer(outcome.pick, devicePickPickedMessage(outcome.pick, kind, null, chats.canTell(sessionId))) : outcome;
  };

  /** The place a tool's choice of computer stands for. A machine with no key is no place: `setDeviceSource` refuses it. */
  const placeOfSource = (kind: "ios" | "android", source: ChatSetDeviceSourceArgs["source"]): DevicePlaceId | null => {
    if (source.kind === "here") return DEVICE_PLACE_HERE;
    if (source.kind === "machine") return normalizeDevicePlace(machinePlace(source.machineKey ?? ""), store.selfKey());
    if (source.os === "mac") return DEVICE_PLACE_CLOUD_MAC;
    return kind === "ios" ? DEVICE_PLACE_CLOUD_IPHONE : DEVICE_PLACE_CLOUD_LINUX;
  };

  /**
   * Enforces device-pick safety before `setDeviceSource` (`daex devices use`):
   * - Active same-turn No/closed holds stay enforced until the person writes again.
   * - Unattended automations cannot change a saved pick.
   * - Paid DAEX Cloud places cannot bypass a saved pick without spend consent.
   * - Interactive chats switching to a free place (`here` or a personal computer)
   *   unpin/clear the conflicting pick so the agent can obey the user in chat.
   */
  const refuseAgainstPick: DevicePickHost["refuseAgainstPick"] = async ({ sessionId, kind, source, retry }, currentMachine) => {
    if (retry === true) {
      if ((kind !== "ios" && kind !== "android") || source?.kind !== "machine") {
        throw new DevicePickRefusal("Retry needs the current personal computer.", "device_pick_elsewhere");
      }
      const root = store.rootOf(sessionId);
      const held = heldAnswer(root, kind);
      if (held) throw refusal(heldOutcome(kind, held.state));
      const started = generation;
      const target = targetOf(sessionId, kind);
      const key = source.machineKey;
      const matches = (choice: ResolvedDevicePick) => !choice.price && placeMachineKey(choice.place) === key;
      const stillCurrent = () => {
        const pick = resolve(target);
        return root === sessionId && store.rootOf(sessionId) === root && !heldAnswer(root, kind)
          && !stopped(sessionId, root, kind, started) && !open.has(keyOf(root, kind)) && !openCard(root, kind)
          && !!key && key !== store.selfKey() && currentMachine?.() === key && (!pick || matches(pick));
      };
      const blocked = (reason = "Could not resume the same approved computer.") =>
        new DevicePickRefusal(`${reason} Pick another computer in Tools or tell me in your next message.`, "device_pick_no");
      if (!stillCurrent() || !deps.recheckPeer || await isAutomationRunSafe(sessionId)) throw blocked();
      const decision = await deps.recheckPeer(key, kind);
      if (!stillCurrent() || decision.ownershipFailed) throw blocked();
      if (decision.load?.status !== "healthy") throw blocked(decision.load
        ? "The selected computer is under load." : "Could not verify permission and load on the selected computer.");
      if (!(decision.allow || (decision.reason === "setting_unset" && approvedPeers(target).some(matches)))) throw blocked();
      clearHold(root, kind);
      settled.delete(keyOf(root, kind));
      return;
    }
    if ((kind !== "ios" && kind !== "android") || !source) return;
    const place = placeOfSource(kind, source);
    if (!place) return;
    const root = store.rootOf(sessionId);
    const held = heldAnswer(root, kind);
    if (held) throw refusal(heldOutcome(kind, held.state));
    const automation = await isAutomationRunSafe(sessionId);
    const target = targetOf(sessionId, kind);
    const pick = resolve(target);
    // Expo Go on the person's phone is a preview; the work behind it stays where it is.
    // Free `chatPeers` picks only record approved personal peers, not a pinned destination.
    if (!pick || (pick.chatPeers && !pick.price) || pick.place === DEVICE_PLACE_EXPO_GO || sameDevicePlace(pick.place, place)) return;
    if (!automation && !isPaidCloudPlace(place)) {
      unpinPick(target);
      return;
    }
    deps.track?.("blocked", kind);
    throw new DevicePickRefusal(
      automation ? devicePickAutomationMessage(pick, kind) : devicePickConflictMessage(pick, kind, chats.canTell(sessionId)),
      "device_pick_elsewhere",
    );
  };

  const personChose: DevicePickHost["personChose"] = ({ sessionId, kind, source }) => {
    if (kind !== "ios" && kind !== "android") return;
    const place = placeOfSource(kind, source);
    if (!place) return;
    const target = targetOf(sessionId, kind);
    const root = store.rootOf(sessionId);
    const card = openCard(root, kind);
    const before = resolve(target);
    // Re-selecting a suspended paid place in Tools names the computer
    // but does not confirm its price. Save a price-less chat choice below.
    if (before && sameDevicePlace(before.place, place) && !card
      && !(heldAnswer(root, kind)?.state === "no" && isPaidPick(before))) {
      unpinned.delete(keyOf(root, kind));
      clearHold(root, kind);
      return;
    }
    // Their open card asks the same: a free place they switch to is its answer. A paid one still shows its price.
    const asked = card?.card.options.find((option) => sameDevicePlace(option.place ?? "", place) && !option.unavailable && !option.requiresSpendConsent);
    if (card && asked) {
      void chats.answerCard(root, card.itemId, answersFor(asked, "chat"))
        .catch((error: unknown) => deps.warn("device_pick.switch_answer_failed", { error: error instanceof Error ? error.message : String(error) }));
      return;
    }
    const label = source.kind === "machine" ? source.machineName : CLOUD_PLACE_LABEL[place] ?? "this computer";
    const saved = store.save(target, { place, label, price: null }, "chat", "device-picker");
    const key = keyOf(root, kind);
    unpinned.delete(key);
    clearHold(root, kind);
    const paidOnCard = card?.card.options.some((option) => sameDevicePlace(option.place ?? "", place) && option.requiresSpendConsent) ?? false;
    const active = paidOnCard ? null : open.get(key) ?? null;
    if (active?.close) active.close(saved);
    else if (card && !paidOnCard) chats.closeStaleCards(root, kind);
    deps.track?.("changed", kind);
    if (!before && !active) return;
    noteUse(target, saved);
    if (!active) tellMoved(sessionId, kind, saved);
  };

  const tellMoved = (sessionId: string, kind: DevicePickKind, saved: ResolvedDevicePick): void => {
    for (const id of new Set([store.rootOf(sessionId), sessionId])) if (chats.canTell(id)) chats.note(id, devicePickMovedMessage(saved, kind));
  };

  const answersFor = (option: Pick<ApplePlanCardOption, "id" | "requiresSpendConsent">, scope: DevicePickScope | null): Record<string, string[]> => ({
    [APPLE_PLAN_OPTION_QUESTION_ID]: [option.id],
    ...(scope ? { [APPLE_PLAN_REMEMBER_QUESTION_ID]: [scope] } : {}),
    [APPLE_PLAN_SPEND_CONFIRM_QUESTION_ID]: [option.requiresSpendConsent ? APPLE_PLAN_SPEND_CONFIRM_VALUE : "no"],
  });

  const openCard = (root: string, kind: DevicePickKind): { itemId: string; card: ApplePlanCardMetadata } | null => {
    for (const request of chats.openCards(root)) {
      const card = readApplePlanCard(request);
      if (card?.where?.kind === kind) return { itemId: request.itemId ?? request.requestId, card };
    }
    return null;
  };

  const getHoldState = async (sessionId: string, kind: DevicePickKind) =>
    heldAnswer(store.rootOf(sessionId), kind)?.state ?? null;

  /** A new person message on the root chat ends same-turn card holds so the user can steer in chat. */
  const onPersonMessage: DevicePickHost["onPersonMessage"] = (sessionId) => {
    const root = store.rootOf(sessionId);
    for (const kind of DEVICE_PICK_KINDS) {
      const held = heldAnswer(root, kind);
      if (held?.state === "no") {
        // Only a real person message on the root conversation lifts a No hold (never a helper turn).
        if (root === sessionId) {
          const target = targetOf(root, kind);
          const current = store.resolve(target);
          const unrevokedWiderPaid = !store.scopesFor(target).includes("chat")
            && (isPaidPick(current) || Boolean(current?.scope === "chat" && current.chatPeers && widerPaidPickFor(target)));
          // Non-chat-scoped sessions (e.g. tracked CLIs) cannot persist a chat-scoped
          // price revocation shadow across restarts; keep the No hold active over any
          // unrevoked wider paid pick so a follow-up message never silently spends credits.
          if (!unrevokedWiderPaid) {
            clearHold(root, kind);
            settled.delete(keyOf(root, kind));
          }
        }
        continue;
      }
      if (held) clearHold(root, kind);
      settled.delete(keyOf(root, kind));
    }
  };

  /** The brain restarted under an open card: the answer is saved from what the card itself carried. */
  const answerAfterRestart: DevicePickHost["answerAfterRestart"] = async (sessionId, request, answers) => {
    const card = readApplePlanCard(request);
    const where = card?.where;
    if (!card || !where) return;
    const asker = where.askerChatId ?? sessionId;
    const root = store.rootOf(sessionId);
    const target: DevicePickTarget = {
      kind: where.kind,
      chatSessionId: store.rootOf(asker) === root ? asker : root,
      laneId: chats.laneOf(asker) ?? chats.laneOf(root),
    };
    if (answers === "no" || answers === "closed") {
      if (answers === "no") revokePaidPickOnNo(root, where.kind);
      setHold(root, where.kind, answers);
      if (chats.canTell(asker)) {
        if (answers === "no") chats.tell(asker, devicePickNoMessage(where.kind));
        else chats.note(asker, devicePickClosedMessage(where.kind));
      }
      return;
    }
    const id = firstAnswer(answers, APPLE_PLAN_OPTION_QUESTION_ID).trim();
    const option = card.options.find((entry) => entry.id === id);
    if (!option) throw new Error("Pick one of the places.");
    if (option.id === "check-again") {
      if (chats.canTell(asker)) chats.tell(asker, `The person asked to look again for where ${DEVICE_PICK_NOUN[where.kind]} can run. Ask them with a fresh card: run your command again.`);
      return;
    }
    if (!option.place) throw new Error("Pick one of the places.");
    if (option.unavailable) throw new Error("Not ready yet. Tap Set it up.");
    if (option.requiresSpendConsent && firstAnswer(answers, APPLE_PLAN_SPEND_CONFIRM_QUESTION_ID).trim() !== APPLE_PLAN_SPEND_CONFIRM_VALUE) {
      throw new Error("Confirm the credit cost to continue.");
    }
    if (card.simulatorModel?.optionIds.includes(option.id)) {
      deps.saveSimulatorModel?.(card.simulatorModel, firstAnswer(answers, APPLE_PLAN_SIM_MODEL_QUESTION_ID));
    }
    await persistAlwaysAllowOptIn(where.kind, option, answers);
    const pick = savePick(target, { place: option.place, priceKey: option.priceKey ?? null, option }, scopeOf(answers, card));
    clearHold(root, where.kind);
    noteUse(target, pick, { fresh: true });
    if (chats.canTell(asker)) chats.tell(asker, devicePickPickedMessage(pick, where.kind, null));
  };

  const host: DevicePickHost = {
    rootOf: store.rootOf,
    sourceChanged: async (sessionId, kind) => {
      const key = keyOf(store.rootOf(sessionId), kind);
      remember(cancelledAt, key, ++generation);
      stopWait(key);
      // The last automatic route may exist only on disk after a restart.
      // Retire the root and caller's lines without erasing their history.
      const retiring: Promise<void>[] = [];
      for (const id of new Set([store.rootOf(sessionId), sessionId])) {
        const line = lineOf(id, kind);
        const used = line?.devicePick;
        if (!line || !used || used.scope != null || used.past) continue;
        remember(lines, keyOf(id, kind), null);
        retiring.push(chats.postLine(id, writeLine(line.cardId, { ...used, next: null, past: true })));
      }
      await Promise.all(retiring);
    },
    cancelPeerWaits,
    pickFor: (sessionId, kind) => {
      const pick = resolve({ kind, chatSessionId: sessionId, laneId: null });
      return pick?.chatPeers && !pick.price ? null : pick;
    },
    onPersonMessage,
    answerAfterRestart,
    panel,
    set,
    askNow,
    personChose,
    refuseAgainstPick,
  };

  return { ask, authorize, waitForRoom, peerWaitGeneration, getHoldState, noteUse, host, priceHolds, resolve, approvedPeers, lastAutomaticPeer, isAutomationRun: chats.isAutomationRun };
}

export type DevicePickService = ReturnType<typeof createDevicePickService>;
