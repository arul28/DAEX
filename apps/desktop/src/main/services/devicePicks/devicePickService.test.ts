/**
 * The person's device pick is the only thing that lets an agent use their
 * computers or their credits for iPhone, Android and Mac app work. These
 * tests hold that contract: what a yes covers, who it binds, and what never
 * counts as one.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AdeCardPayload } from "../../../shared/adeCard";
import {
  APPLE_PLAN_OPTION_QUESTION_ID,
  APPLE_PLAN_REMEMBER_QUESTION_ID,
  APPLE_PLAN_SIM_MODEL_QUESTION_ID,
  APPLE_PLAN_SPEND_CONFIRM_QUESTION_ID,
  APPLE_PLAN_SPEND_CONFIRM_VALUE,
  applePlanPriceKey,
  readApplePlanCard,
  type MobilePlanFacts,
} from "../../../shared/applePlan";
import {
  APPLE_PLAN_ALWAYS_ALLOW_QUESTION_ID,
  APPLE_PLAN_ALWAYS_ALLOW_VALUE,
  SAVED_PEER_PICK_GRACE_MS,
  assessMachineLoad,
  buildUsableMachineHealthSnapshot,
  evaluatePeerAutoChecks,
  evaluateSavedPeerPick,
  isMachineHealthSnapshot,
} from "../../../shared/machineChecksTrust";
import { readDevicePickHold, type DevicePick, type DevicePickHold, type DevicePickKind } from "../../../shared/devicePicks";
import type { PendingInputRequest } from "../../../shared/types/chat";
import { isUserOnlyConsentCard } from "../../../shared/types/macDesktop";
import { openFreshKvDb } from "../../../test/freshKvDb";
import { createApplePlanPrefsStore } from "../apple/applePlanPrefs";
import { createApplePlanResolver, rankPeerMacs, resolveMobilePlan, type RawPeerMacFact } from "../apple/applePlanResolver";
import type { CardRequestChatInput } from "../chat/chatCardRequest";
import type { CloudAccountStatus } from "../adeCloud/cloudAccountStatus";
import { createDevicePicks } from "./devicePickRuntime";
import { listDevicePlaces } from "./devicePlaces";
import { createDevicePickService, type DevicePickServiceDeps, type WherePlace } from "./devicePickService";
import { createDevicePickStore } from "./devicePickStore";

const SELF = "5e1f000000000000";
const STUDIO = "57d1000000000000";
const OTHER_STUDIO = "57d2000000000000";

let dir: string;
let db: Awaited<ReturnType<typeof openFreshKvDb>>;
beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "device-picks-"));
  db = await openFreshKvDb(path.join(dir, "ade.db"), { debug() {}, info() {}, warn() {}, error() {} } as unknown as Parameters<typeof openFreshKvDb>[1]);
});
afterAll(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

type Card = { chat: string; itemId: string; request: PendingInputRequest; answer: (answers: Record<string, string[]> | null) => Promise<void>; close: () => void };

let projects = 0;
/** One project: `main` in lane `L1` with `helper` under it, `next` in the same lane, `far` in lane `L2`. */
function setUp(options: {
  restartOf?: { projectId: string; chatPicks: Map<string, DevicePick>; chatHolds?: Map<string, DevicePickHold>; account: Map<string, DevicePick> };
  saveSimulatorModel?: DevicePickServiceDeps["saveSimulatorModel"];
  recheckPeer?: DevicePickServiceDeps["recheckPeer"];
  onAlwaysAllowChecks?: DevicePickServiceDeps["onAlwaysAllowChecks"];
  canAlwaysAllowStudio?: boolean;
  canSavePick?: (id: string) => boolean;
  canTell?: (id: string) => boolean;
  failEverywhereWrite?: boolean;
  lanes?: Record<string, string>;
  now?: () => number;
  warn?: DevicePickServiceDeps["warn"];
  isAutomationRun?: DevicePickServiceDeps["chats"]["isAutomationRun"];
} = {}) {
  const old = options.restartOf;
  const projectId = old?.projectId ?? `picks-${++projects}`;
  const chatPicks = new Map<string, DevicePick>(old?.chatPicks);
  const chatHolds = new Map<string, DevicePickHold>();
  for (const [key, value] of old?.chatHolds ?? []) {
    const hold = readDevicePickHold(value);
    if (hold) chatHolds.set(key, hold);
  }
  const account = new Map<string, DevicePick>(old?.account);
  const lane: Record<string, string> = { main: "L1", helper: "L1", next: "L1", far: "L2", ...options.lanes };
  const turns = new Map<string, string>([["main", "t1"], ["helper", "t1"], ["next", "t1"], ["far", "t1"]]);
  const automations = new Set<string>();
  const cards: Card[] = [];
  const told: string[] = [];
  const notes: string[] = [];
  const lines = new Map<string, AdeCardPayload>();
  const state = { rate: 5 as number | null, reads: 0, studioOn: true, otherMac: "" };
  const price = () => ({ kind: "credits" as const, label: state.rate === null ? "Uses credits" : `${state.rate} credits/min`, ratePerMin: state.rate, requiresSpendConsent: true });
  const places = async (): Promise<WherePlace[]> => {
    state.reads += 1;
    const base = { subtitle: "", recommended: false, requiresSpendConsent: false, costKind: "free" as const, costBadge: "Free" };
    return [
      {
        place: `machine:${STUDIO}`,
        priceKey: null,
        option: {
          ...base,
          id: `machine:${STUDIO}`,
          label: "Mac Studio",
          machineKey: STUDIO,
          ...(options.canAlwaysAllowStudio ? { canAlwaysAllowChecks: true } : {}),
          ...(state.studioOn ? {} : { unavailable: "Offline", setup: ["Turn it on."] }),
        },
      },
      ...(state.otherMac ? [{
        place: `machine:${OTHER_STUDIO}`, priceKey: null,
        option: { ...base, id: `machine:${OTHER_STUDIO}`, machineKey: OTHER_STUDIO, label: state.otherMac },
      }] : []),
      { place: "cloud-iphone", priceKey: applePlanPriceKey(price()), option: { ...base, id: "cloud-iphone", label: "DAEX Cloud iPhone", costKind: "credits", costBadge: price().label, requiresSpendConsent: true } },
    ];
  };
  const requestChatInput: CardRequestChatInput = (args) => new Promise((resolve) => {
    const itemId = `card-${cards.length + 1}`;
    const drop = () => { card.closed = true; };
    const card: Card & { closed?: boolean } = {
      chat: args.chatSessionId,
      itemId,
      request: { requestId: itemId, itemId, providerMetadata: args.providerMetadata, blocking: args.blocking } as unknown as PendingInputRequest,
      answer: async (answers) => {
        if (answers) await args.beforeAccept?.(answers);
        drop();
        resolve({ decision: answers ? "accept" : "decline", answers: answers ?? {}, responseText: null });
      },
      close: () => { drop(); resolve({ decision: "cancel", answers: {}, responseText: null }); },
    };
    args.signal?.addEventListener("abort", card.close);
    cards.push(card);
  });
  const open = (chat: string) => cards.filter((card) => card.chat === chat && !(card as { closed?: boolean }).closed);
  const store = createDevicePickStore({
    projectId,
    prefs: createApplePlanPrefsStore({ db }),
    hasProjectStore: true,
    everywhere: {
      read: (kind) => account.get(kind),
      write: (kind, pick) => {
        if (options.failEverywhereWrite) throw new Error("Couldn’t save the account-wide pick.");
        if (pick) account.set(kind, pick); else account.delete(kind);
      },
    },
    chats: {
      parentOf: (id) => (id === "helper" ? "main" : null),
      laneOf: (id) => lane[id] ?? null,
      pickOf: (id, kind) => chatPicks.get(`${id}:${kind}`) ?? null,
      ...(options.canSavePick ? { canSavePick: options.canSavePick } : {}),
      savePick: (id, kind, pick) => { if (pick) chatPicks.set(`${id}:${kind}`, pick); else chatPicks.delete(`${id}:${kind}`); },
    },
    selfKey: () => SELF,
  });
  const deps: DevicePickServiceDeps = {
    store,
    places,
    chats: {
      laneOf: (id) => lane[id] ?? null,
      requestChatInput,
      closeStaleCards: () => {},
      openCards: (id) => open(id).map((card) => card.request),
      answerCard: async (id, itemId, answers) => { await open(id).find((card) => card.itemId === itemId)!.answer(answers); },
      canTell: options.canTell ?? (() => true),
      tell: (id, note) => { told.push(`${id}: ${note}`); },
      note: (id, note) => { notes.push(`${id}: ${note}`); },
      turnOf: (id) => turns.get(id) ?? null,
      titleOf: async (id) => id,
      isAutomationRun: options.isAutomationRun ?? (async (id) => automations.has(id)),
      postLine: async (id, card) => { lines.set(`${id}:${card.cardId}`, card); },
      lastLine: () => null,
      holdOf: (id, kind) => chatHolds.get(`${id}:${kind}`) ?? null,
      saveHold: (id, kind, hold) => { if (hold) chatHolds.set(`${id}:${kind}`, hold); else chatHolds.delete(`${id}:${kind}`); },
    },
    warn: options.warn ?? (() => {}),
  };
  const service = createDevicePickService({
    ...deps,
    ...(options.now ? { now: options.now } : {}),
    recheckPeer: options.recheckPeer,
    saveSimulatorModel: options.saveSimulatorModel ?? null,
    onAlwaysAllowChecks: options.onAlwaysAllowChecks ?? null,
  });
  const use = (chat: string, target: string, extra: Partial<Parameters<typeof service.authorize>[0]> = {}) =>
    service.authorize({ kind: "ios", chatSessionId: chat, laneId: lane[chat] ?? null, target, paid: target === "cloud-iphone", ...extra })
      .then(() => "runs", (error: Error & { code?: string }) => error.code ?? error.message);
  /** Waits until a card is open in this chat. */
  const card = async (chat = "main") => {
    await vi.waitFor(() => expect(open(chat)).toHaveLength(1), { timeout: 5_000, interval: 2 });
    return open(chat)[0]!;
  };
  return { projectId, chatPicks, chatHolds, account, service, store, use, card, open, cards, told, notes, lines, turns, automations, state };
}

const pick = (id: string, scope: string, paid = false): Record<string, string[]> => ({
  [APPLE_PLAN_OPTION_QUESTION_ID]: [id],
  [APPLE_PLAN_REMEMBER_QUESTION_ID]: [scope],
  ...(paid ? { [APPLE_PLAN_SPEND_CONFIRM_QUESTION_ID]: [APPLE_PLAN_SPEND_CONFIRM_VALUE] } : {}),
});

describe("the person's device pick", () => {
  it("continues on the same personal simulator after an automatic launch makes it busy, without sharing consent", async () => {
    const at = setUp();
    const studio = `machine:${STUDIO}`;
    const busy = { peerAction: "tapElement", alwaysAllowed: async () => ({ allow: false, reason: "busy" } as const) };
    await expect(at.use("main", studio, {
      targetLabel: "Mac Studio", peerAction: "launch", alwaysAllowed: async () => ({ allow: true }),
    })).resolves.toBe("runs");
    await expect(at.use("helper", studio, busy)).resolves.toBe("runs");
    const changed = at.use("helper", studio, busy);
    at.service.host.sourceChanged!("main", "ios");
    await expect(changed).resolves.toBe("device_pick_elsewhere");
    await expect(at.use("main", studio, { alwaysAllowed: async () => true })).resolves.toBe("runs");
    await expect(at.use("main", studio, { ...busy, peerAction: "launch" })).resolves.toBe("device_pick_cooling");
    expect(at.cards).toHaveLength(0);
    expect(at.chatPicks.size).toBe(0);
    const unrelated = at.use("next", studio, busy);
    (await at.card("next")).close();
    await expect(unrelated).resolves.toBe("device_pick_closed");
    const revoked = at.use("main", studio, {
      ...busy, alwaysAllowed: async () => ({ allow: false, reason: "setting_off", busy: true }),
    });
    await (await at.card()).answer(null);
    await expect(revoked).resolves.toBe("device_pick_no");
    await expect(at.use("helper", studio, busy)).resolves.toBe("device_pick_no");
  });

  it("requires separate approval for remote Mac control and never dispatches a stopped command on a late answer", async () => {
    const at = setUp();
    const place = `machine:${STUDIO}`;
    const pending = at.use("helper", place, { kind: "mac" });
    const card = await at.card();
    at.service.host.cancelPeerWaits!("main");
    await card.answer(pick(place, "chat"));
    await expect(pending).resolves.toBe("device_pick_elsewhere");
    await expect(at.use("main", place, { kind: "mac" })).resolves.toBe("runs");
    expect(at.cards).toHaveLength(1);
  });

  it("spends credits only on a yes to the price, reuses that yes over a restart, and asks again at a higher or unknown one", async () => {
    const one = setUp();
    const run = one.use("main", "cloud-iphone");
    const card = await one.card();
    // Only the person can answer it, and the chat's text box stays open.
    expect(isUserOnlyConsentCard(card.request.providerMetadata)).toBe(true);
    expect(card.request.blocking).toBe(false);
    await expect(card.answer(pick("cloud-iphone", "lane"))).rejects.toThrow(/Confirm the credit cost/);
    await card.answer(pick("cloud-iphone", "lane", true));
    await expect(run).resolves.toBe("runs");

    // A stale client cannot widen chat-only approval by answering lane.
    const two = setUp({ restartOf: one });
    for (const chat of ["main", "helper", "main"]) await expect(two.use(chat, "cloud-iphone")).resolves.toBe("runs");
    two.state.rate = 4;
    await expect(two.use("main", "cloud-iphone")).resolves.toBe("runs");
    expect(two.cards).toHaveLength(0);
    // Even a sibling chat in the same lane has no spend approval.
    const sibling = two.use("next", "cloud-iphone");
    (await two.card("next")).close();
    await expect(sibling).resolves.toBe("device_pick_closed");

    for (const rate of [6, null]) {
      const later = setUp({ restartOf: one });
      later.state.rate = rate;
      const again = later.use("main", "cloud-iphone");
      expect(readApplePlanCard((await later.card()).request)?.where?.notice).toMatch(/price .* changed/i);
      await later.open("main")[0]!.answer(null);
      await expect(again).resolves.toBe("device_pick_no");
    }
  });

  it("prices a paid answer at that moment: a rate that rose under the card shows a new card and saves nothing", async () => {
    const at = setUp();
    const run = at.use("main", "cloud-iphone");
    const first = await at.card();
    at.state.rate = 9;
    await expect(first.answer(pick("cloud-iphone", "everywhere", true))).rejects.toThrow(/price .* changed/);
    await vi.waitFor(() => expect(at.cards).toHaveLength(2));
    const second = await at.card();
    expect(second.itemId).not.toBe(first.itemId);
    expect(at.service.resolve({ kind: "ios", chatSessionId: "main", laneId: "L1" })).toBeNull();
    await second.answer(pick("cloud-iphone", "chat", true));
    await expect(run).resolves.toBe("runs");
    expect(at.service.resolve({ kind: "ios", chatSessionId: "main", laneId: "L1" })).toMatchObject({ scope: "chat", price: expect.stringContaining("9 credits/min") });
  });

  it("shares approved peers across checks and helpers without pinning jobs or granting a new host", async () => {
    const at = setUp();
    // This computer is where the chat already runs: no card.
    await expect(at.use("main", "here")).resolves.toBe("runs");
    // A helper's ask shows in the chat the person talks to, says who asks, and a second ask joins it.
    const asks = [at.use("helper", `machine:${STUDIO}`), at.use("main", "cloud-iphone")];
    const card = await at.card();
    expect(readApplePlanCard(card.request)?.where).toMatchObject({ helper: true, askerChatId: "helper", scopes: ["chat"], defaultScope: "chat" });
    await card.answer(pick(`machine:${STUDIO}`, "chat"));
    await expect(Promise.all(asks)).resolves.toEqual(["runs", "device_pick_elsewhere"]);
    expect(at.cards).toHaveLength(1);
    const studio = `machine:${STUDIO}`;
    const second = `machine:${OTHER_STUDIO}`;
    const healthy = { alwaysAllowed: async () => ({ allow: false, reason: "setting_unset" } as const) };
    await expect(at.use("helper", "here")).resolves.toBe("runs");
    await expect(at.use("helper", studio, { ...healthy, kind: "android" })).resolves.toBe("runs");
    await expect(at.use("helper", studio, {
      kind: "android", alwaysAllowed: async () => ({ allow: false, reason: "setting_unset_busy", busy: true }),
    })).resolves.toBe("device_pick_cooling");
    at.state.otherMac = "Mac mini";
    const next = at.use("helper", second, healthy);
    await (await at.card()).answer(pick(second, "chat"));
    await expect(next).resolves.toBe("runs");
    const after = setUp({ restartOf: at });
    for (const place of [studio, second]) {
      await expect(after.use("main", place, healthy)).resolves.toBe("runs");
    }
    const unrelated = after.use("next", studio, healthy);
    (await after.card("next")).close();
    await expect(unrelated).resolves.toBe("device_pick_closed");
    const revoked = after.use("helper", studio, {
      alwaysAllowed: async () => ({ allow: false, reason: "setting_off", settingRevokedAtMs: Date.now() + 1 }),
    });
    (await after.card()).close();
    await expect(revoked).resolves.toBe("device_pick_closed");
  });

  it("holds No and dismissal for the current turn, lifts on a new root person message without pre-approving paid Cloud", async () => {
    const at = setUp();
    const closed = at.use("main", "cloud-iphone");
    (await at.card()).close();
    await expect(closed).resolves.toBe("device_pick_closed");
    await expect(at.use("main", "cloud-iphone")).resolves.toBe("device_pick_closed");
    await expect(at.use("main", "here")).resolves.toBe("device_pick_closed");
    at.service.host.onPersonMessage("main");
    expect(at.service.resolve({ kind: "ios", chatSessionId: "main", laneId: "L1" })).toBeNull();
    const declined = at.use("main", "cloud-iphone");
    const card = await at.card();
    // A chat message while a card is open cannot answer or close the card.
    at.service.host.onPersonMessage("main");
    expect(at.open("main")).toEqual([card]);
    await card.answer(null);
    await expect(declined).resolves.toBe("device_pick_no");
    // Same turn (and helper turns) stay held to prevent retry loops.
    at.service.host.onPersonMessage("helper");
    await expect(at.use("helper", "cloud-iphone")).resolves.toBe("device_pick_no");
    await expect(at.use("main", "here")).resolves.toBe("device_pick_no");
    expect(at.cards).toHaveLength(2);
    // A new root person message lifts the same-turn hold so the person can steer in chat.
    at.service.host.onPersonMessage("main");
    expect(at.service.resolve({ kind: "ios", chatSessionId: "main", laneId: "L1" })).toBeNull();
    await expect(at.use("main", "here")).resolves.toBe("runs");
    // Paid DAEX Cloud STILL requires explicit spend consent after lifting the hold.
    const cloudAgain = at.use("helper", "cloud-iphone");
    await (await at.card()).answer(null);
    await expect(cloudAgain).resolves.toBe("device_pick_no");
    expect(at.cards).toHaveLength(3);
    at.service.host.personChose({ sessionId: "main", kind: "ios", source: { kind: "machine", machineKey: STUDIO, machineName: "Mac Studio" } });
    await expect(at.use("main", `machine:${STUDIO}`)).resolves.toBe("runs");
    // Declining a change holds for the current turn (including against automations).
    await expect(at.service.host.askNow({ sessionId: "main", kind: "ios", change: true, why: "Xcode too old", recommend: "Old Mac" })).rejects.toThrow(/Mac Studio/);
    const changeAsk = at.service.host.askNow({ sessionId: "main", kind: "ios", change: true, why: "Xcode too old", recommend: "cloud" });
    const change = await at.card();
    expect(readApplePlanCard(change.request)?.options.filter((option) => option.recommended).map((option) => option.place)).toEqual(["cloud-iphone"]);
    await change.answer(null);
    const changeResult = await changeAsk;
    expect(changeResult).toMatchObject({ state: "no" });
    expect(changeResult.message).toMatch(/Tools pane/i);
    expect(changeResult.message).toMatch(/next message/i);
    expect(changeResult.message).not.toMatch(/Leave this work stopped/i);
    await expect(at.use("main", `machine:${STUDIO}`)).resolves.toBe("device_pick_no");
    // A same-turn No comes before the saved pick even if an automation takes over.
    const useHere = () => at.service.host.refuseAgainstPick({ sessionId: "main", kind: "ios", source: { kind: "here" } });
    await expect(useHere()).rejects.toMatchObject({ code: "device_pick_no" });
    at.automations.add("main");
    await expect(useHere()).rejects.toMatchObject({ code: "device_pick_no" });
    at.automations.delete("main");
    // Next root person message lifts the hold and lets the person switch cleanly.
    at.service.host.onPersonMessage("main");
    await expect(useHere()).resolves.toBeUndefined();
    await expect(at.use("main", "here")).resolves.toBe("runs");
  });

  it("an answer that comes after the agent moved on, or was stopped, still reaches it", async () => {
    const at = setUp();
    const place = { kind: "ios" as const, chatSessionId: "helper", laneId: "L1", places: [] as WherePlace[], reread: async () => [], waitMs: 1_000 };
    void at.use("main", "cloud-iphone");
    const card = await at.card();
    // The helper joins the open card and gives up waiting; main's turn is stopped under its own wait.
    await expect(at.service.ask(place)).resolves.toMatchObject({ state: "waiting" });
    at.turns.delete("main");
    await card.answer(pick(`machine:${STUDIO}`, "lane"));
    await vi.waitFor(() => expect(at.told.map((entry) => entry.split(":")[0]).sort()).toEqual(["helper", "main"]));
    expect(at.told[0]).toContain("Mac Studio");
  });

  it("resumes only a user-requested retry of the same healthy, approved personal peer", async () => {
    const load = { status: "healthy" as const, reasons: [], summary: "idle" };
    const probe = vi.fn(async () => ({ allow: true, load }));
    const at = setUp({ recheckPeer: probe });
    const declined = at.use("main", "cloud-iphone");
    await (await at.card()).answer(null);
    await expect(declined).resolves.toBe("device_pick_no");
    const host = at.service.host;
    const retry = (sessionId = "main", current = STUDIO) => host.refuseAgainstPick({
      sessionId, kind: "ios", source: { kind: "machine", machineKey: STUDIO, machineName: "Studio" }, retry: true,
    }, () => current);
    const denied = { code: "device_pick_no" };
    // Helper messages do not lift a root No hold.
    host.onPersonMessage("helper");
    await expect(retry()).rejects.toMatchObject(denied);
    await expect(at.use("main", "here")).resolves.toBe("device_pick_no");
    // Root person message lifts the hold; retry still validates root, current machine, automation, and peer health.
    host.onPersonMessage("main");
    await expect(retry("helper")).rejects.toMatchObject(denied);
    await expect(retry("main", OTHER_STUDIO)).rejects.toMatchObject(denied);
    at.automations.add("main");
    await expect(retry()).rejects.toMatchObject(denied);
    at.automations.delete("main");
    expect(probe).not.toHaveBeenCalled();
    probe.mockResolvedValueOnce({ allow: false, load });
    await expect(retry()).rejects.toMatchObject(denied);
    probe.mockImplementationOnce(async () => {
      host.cancelPeerWaits?.("main");
      return { allow: true, load };
    });
    await expect(retry()).rejects.toMatchObject(denied);
    await retry();
    await expect(at.use("main", `machine:${STUDIO}`, { alwaysAllowed: probe })).resolves.toBe("runs");
    expect(at.cards).toHaveLength(1);
  });

  it("revokes a declined paid Cloud pick so next-turn messages require fresh spend confirmation while unblocking free hosts", async () => {
    const at = setUp();
    const first = at.use("main", "cloud-iphone");
    await (await at.card()).answer(pick("cloud-iphone", "lane", true));
    await expect(first).resolves.toBe("runs");
    const changeDevice = () => at.service.host.askNow({ sessionId: "main", kind: "ios", change: true, why: "Choose again" });
    const dismiss = changeDevice();
    (await at.card()).close();
    await expect(dismiss).resolves.toMatchObject({ state: "closed" });
    await expect(at.service.host.askNow({ sessionId: "main", kind: "ios" })).resolves.toMatchObject({ state: "picked" });
    await expect(at.use("helper", "cloud-iphone", { paid: false })).resolves.toBe("runs");
    await expect(at.use("helper", "cloud-iphone")).resolves.toBe("device_pick_closed");
    await expect(at.use("helper", "here")).resolves.toBe("device_pick_closed");
    at.service.host.onPersonMessage("main");
    const change = changeDevice();
    await (await at.card()).answer(null);
    await expect(change).resolves.toMatchObject({ state: "no" });
    // Same-turn No blocks both Cloud and free hosts before the next person message.
    await expect(at.use("helper", "cloud-iphone", { paid: false })).resolves.toBe("device_pick_no");
    const restarted = setUp({ restartOf: at });
    await expect(restarted.use("helper", "cloud-iphone", { paid: false })).resolves.toBe("device_pick_no");
    // A new root person message lifts the hold for free hosts, but paid Cloud MUST still ask for fresh spend consent.
    restarted.service.host.onPersonMessage("main");
    await expect(restarted.service.host.refuseAgainstPick({
      sessionId: "main", kind: "ios", source: { kind: "cloud" }, retry: true,
    })).rejects.toMatchObject({ code: "device_pick_elsewhere" });
    await expect(restarted.use("main", "here")).resolves.toBe("runs");
    const cloudAfterLift = restarted.use("helper", "cloud-iphone");
    await (await restarted.card()).answer(null);
    await expect(cloudAfterLift).resolves.toBe("device_pick_no");
    // Re-selecting Cloud in Tools still requires explicit spend confirmation on a card.
    at.service.host.personChose({ sessionId: "main", kind: "ios", source: { kind: "cloud" } });
    const fromTools = at.use("main", "cloud-iphone");
    await (await at.card()).answer(null);
    await expect(fromTools).resolves.toBe("device_pick_no");
  });

  it("allows interactive switches to free hosts without device_pick_elsewhere while guarding paid Cloud, automations, and peer trust", async () => {
    const at = setUp();
    at.state.otherMac = "MacBook";
    // 1. Saved lane pick (Mac Studio): interactive chat can switch to a free personal computer or here.
    at.store.save({ kind: "ios", chatSessionId: "main", laneId: "L1" }, { place: `machine:${STUDIO}`, label: "Mac Studio", price: null }, "lane", "device-picker");
    // Paid Cloud places remain blocked against a saved pick.
    for (const source of [
      { kind: "cloud" as const },
      { kind: "cloud" as const, os: "mac" as const },
      { kind: "cloud" as const, os: "linux" as const },
    ]) {
      const kind = source.os === "linux" ? "android" : "ios";
      if (kind === "android") {
        at.store.save({ kind: "android", chatSessionId: "main", laneId: "L1" }, { place: `machine:${STUDIO}`, label: "Mac Studio", price: null }, "lane", "device-picker");
      }
      await expect(at.service.host.refuseAgainstPick({ sessionId: "main", kind, source }))
        .rejects.toMatchObject({ code: "device_pick_elsewhere" });
    }
    // Unattended automations remain blocked even when switching to a free host.
    at.automations.add("main");
    await expect(at.service.host.refuseAgainstPick({ sessionId: "main", kind: "ios", source: { kind: "here" } }))
      .rejects.toMatchObject({ code: "device_pick_elsewhere" });
    await expect(at.service.host.refuseAgainstPick({
      sessionId: "main", kind: "ios", source: { kind: "machine", machineKey: OTHER_STUDIO, machineName: "MacBook" },
    })).rejects.toMatchObject({ code: "device_pick_elsewhere" });
    at.automations.delete("main");

    // Interactive switch to MacBook succeeds without device_pick_elsewhere and unpins only this chat.
    await expect(at.service.host.refuseAgainstPick({
      sessionId: "main", kind: "ios", source: { kind: "machine", machineKey: OTHER_STUDIO, machineName: "MacBook" },
    })).resolves.toBeUndefined();
    expect(at.service.host.pickFor("main", "ios")).toBeNull();
    expect(at.service.host.pickFor("next", "ios")).toMatchObject({ place: `machine:${STUDIO}`, scope: "lane" });
    // Allowed personal computer runs immediately; unapproved peer still requires card consent (never bypassed!).
    await expect(at.use("main", `machine:${OTHER_STUDIO}`, { alwaysAllowed: async () => ({ allow: true }) })).resolves.toBe("runs");
    const unapproved = at.use("main", `machine:${OTHER_STUDIO}`, { alwaysAllowed: async () => ({ allow: false }) });
    (await at.card()).close();
    await expect(unapproved).resolves.toBe("device_pick_closed");
    at.service.host.onPersonMessage("main");

    // 2. Switching away from a paid Cloud pick to a free host unblocks the free host and revokes paid reuse.
    const paidRun = at.use("main", "cloud-iphone");
    await (await at.card()).answer(pick("cloud-iphone", "chat", true));
    await expect(paidRun).resolves.toBe("runs");
    await expect(at.service.host.refuseAgainstPick({ sessionId: "main", kind: "ios", source: { kind: "here" } })).resolves.toBeUndefined();
    await expect(at.use("main", "here")).resolves.toBe("runs");
    const paidAgain = at.use("main", "cloud-iphone");
    await (await at.card()).answer(null);
    await expect(paidAgain).resolves.toBe("device_pick_no");

    // 3. Lane-scoped paid Cloud pick declined on No still requires fresh spend consent on next turn,
    // while sibling chats keep their lane default.
    at.store.save({ kind: "ios", chatSessionId: "next", laneId: "L1" }, {
      place: "cloud-iphone", label: "DAEX Cloud iPhone", price: "credits|5|5 credits/min",
    }, "lane", "device-picker");
    const laneDecline = at.service.host.askNow({ sessionId: "next", kind: "ios", change: true, why: "Check options" });
    await (await at.card("next")).answer(null);
    await expect(laneDecline).resolves.toMatchObject({ state: "no" });
    at.service.host.onPersonMessage("next");
    const laneCloudAgain = at.use("next", "cloud-iphone");
    await (await at.card("next")).answer(null);
    await expect(laneCloudAgain).resolves.toBe("device_pick_no");
  });

  it("a Tools choice for next time preserves this chat's No", async () => {
    const at = setUp();
    const run = at.use("main", "cloud-iphone");
    await (await at.card()).answer(null);
    await expect(run).resolves.toBe("device_pick_no");
    at.store.save({ kind: "ios", chatSessionId: "main", laneId: "L1" }, { place: "here", label: "This Mac", price: null }, "lane", "device-picker");
    at.state.otherMac = "Mac Mini";
    await at.service.host.set({ sessionId: "main", kind: "ios", place: `machine:${OTHER_STUDIO}`, scope: "lane", when: "next" });
    const restarted = setUp({ restartOf: at });
    await expect(restarted.use("main", "here")).resolves.toBe("device_pick_no");
    expect(restarted.service.resolve({ chatSessionId: "main", kind: "ios", laneId: "L1" })).toMatchObject({ place: "here", scope: "chat" });
    expect(restarted.service.resolve({ chatSessionId: "next", kind: "ios", laneId: "L1" })?.place).toBe(`machine:${OTHER_STUDIO}`);
  });

  it("an automation never stops to ask, and a saved always-allow counts as the yes", async () => {
    const at = setUp();
    at.automations.add("far");
    await expect(at.service.host.askNow({ sessionId: "far", kind: "ios" })).resolves.toMatchObject({ state: "closed" });
    await expect(at.use("far", "cloud-iphone")).resolves.toBe("device_pick_closed");
    await expect(at.use("main", "cloud-iphone", { alwaysAllowed: async () => true })).resolves.toBe("runs");
    expect(at.cards).toHaveLength(0);
  });

  it("'use next time' leaves this chat where it is, and 'switch now' moves it and tells the agent", async () => {
    const at = setUp();
    void at.use("main", `machine:${STUDIO}`);
    await (await at.card()).answer(pick(`machine:${STUDIO}`, "lane"));
    const change = { sessionId: "main", kind: "ios" as const, place: "cloud-iphone", scope: "lane" as const };
    await expect(at.service.host.set({ ...change, when: "next" })).rejects.toThrow(/Confirm the credit cost/);
    // The price rose while the panel was open: the yes was to the old one.
    const shown = async () => (await at.service.host.panel("main", "ios")).places.find((place) => place.id === "cloud-iphone")!.price!;
    const old = await shown();
    at.state.rate = 9;
    await expect(at.service.host.set({ ...change, when: "next", confirmedPrice: old })).rejects.toThrow(/price .* changed/);
    await at.service.host.set({ ...change, when: "next", confirmedPrice: await shown() });
    await expect(at.use("main", `machine:${STUDIO}`, {
      alwaysAllowed: async () => ({ allow: false, reason: "setting_unset" }),
    })).resolves.toBe("runs");
    await expect(at.use("next", `machine:${STUDIO}`)).resolves.toBe("device_pick_elsewhere");
    expect(at.notes).toEqual([]);
    await at.service.host.set({ ...change, when: "now", confirmedPrice: await shown() });
    await expect(at.use("helper", `machine:${STUDIO}`)).resolves.toBe("device_pick_elsewhere");
    expect(at.notes.filter((entry) => entry.startsWith("main:"))).toHaveLength(1);
    expect(at.cards).toHaveLength(1);

    // "Use next time" at a wider scope pins this chat, while clearing nearer lane defaults that would hide the new default from future chats.
    const wider = setUp();
    wider.store.save({ kind: "ios", chatSessionId: "main", laneId: "L1" }, { place: `machine:${STUDIO}`, label: "Mac Studio", price: null }, "lane", "device-picker");
    const widerPrice = (await wider.service.host.panel("main", "ios")).places.find((place) => place.id === "cloud-iphone")!.price!;
    await wider.service.host.set({ sessionId: "main", kind: "ios", place: "cloud-iphone", scope: "project", when: "next", confirmedPrice: widerPrice });
    expect(wider.service.resolve({ kind: "ios", chatSessionId: "main", laneId: "L1" })).toMatchObject({ place: `machine:${STUDIO}`, scope: "chat" });
    expect(wider.service.resolve({ kind: "ios", chatSessionId: "next", laneId: "L1" })).toMatchObject({ place: "cloud-iphone", scope: "project" });

    // A failed account-wide save keeps existing lane/chat picks intact (for both "now" and "next"); tracked CLI sessions reject "next" and receive explicit --machine flags.
    const failing = setUp({ failEverywhereWrite: true });
    failing.store.save({ kind: "ios", chatSessionId: "main", laneId: "L1" }, { place: `machine:${STUDIO}`, label: "Mac Studio", price: null }, "lane", "device-picker");
    await expect(failing.service.host.set({ sessionId: "main", kind: "ios", place: `machine:${STUDIO}`, scope: "everywhere", when: "now" })).rejects.toThrow(/account-wide/);
    expect(failing.service.resolve({ kind: "ios", chatSessionId: "main", laneId: "L1" })).toMatchObject({ place: `machine:${STUDIO}`, scope: "lane" });
    await expect(failing.service.host.set({ sessionId: "main", kind: "ios", place: `machine:${STUDIO}`, scope: "everywhere", when: "next" })).rejects.toThrow(/account-wide/);
    expect(failing.service.resolve({ kind: "ios", chatSessionId: "main", laneId: "L1" })).toMatchObject({ place: `machine:${STUDIO}`, scope: "lane" });

    const trackedCli = setUp({ canSavePick: () => false, canTell: () => false });
    trackedCli.store.save({ kind: "ios", chatSessionId: "main", laneId: "L1" }, { place: `machine:${STUDIO}`, label: "Mac Studio", price: null }, "lane", "device-picker");
    await expect(trackedCli.service.host.set({ sessionId: "main", kind: "ios", place: "cloud-iphone", scope: "project", when: "next", confirmedPrice: await shown() })).rejects.toThrow(/Switch now/);
    expect(trackedCli.service.resolve({ kind: "ios", chatSessionId: "main", laneId: "L1" })).toMatchObject({ place: `machine:${STUDIO}`, scope: "lane" });
    await expect(trackedCli.service.authorize({ kind: "ios", chatSessionId: "main", laneId: "L1", target: "here" })).rejects.toThrow(new RegExp(`--machine ${STUDIO}`));
    expect(await trackedCli.service.host.askNow({ sessionId: "main", kind: "ios" })).toMatchObject({ state: "picked", message: expect.stringContaining(`--machine ${STUDIO}`) });
    trackedCli.store.save({ kind: "ios", chatSessionId: "main", laneId: "L1" }, { place: "cloud-iphone", label: "DAEX Cloud iPhone", price: null }, "lane", "device-picker");
    await expect(trackedCli.service.authorize({ kind: "ios", chatSessionId: "main", laneId: "L1", target: "here" })).rejects.toThrow(/--machine cloud`/);
    trackedCli.store.save({ kind: "ios", chatSessionId: "main", laneId: "L1" }, { place: "cloud-mac", label: "DAEX Cloud Mac", price: null }, "lane", "device-picker");
    await expect(trackedCli.service.authorize({ kind: "ios", chatSessionId: "main", laneId: "L1", target: "here" })).rejects.toThrow(/--machine cloud --os mac/);
    trackedCli.store.save({ kind: "android", chatSessionId: "main", laneId: "L1" }, { place: "cloud-linux", label: "DAEX Cloud computer", price: null }, "lane", "device-picker");
    await expect(trackedCli.service.authorize({ kind: "android", chatSessionId: "main", laneId: "L1", target: "here" })).rejects.toThrow(/--machine cloud`/);
  });

  it("a preview asks through the same card, and saves a simulator model only when the card offered it", async () => {
    const at = setUp();
    const app = path.join(dir, `app-${at.projectId}`);
    fs.mkdirSync(app);
    fs.writeFileSync(path.join(app, "package.json"), JSON.stringify({ dependencies: { expo: "^54.0.0" } }));
    const expo = path.join(app, "node_modules", "expo");
    fs.mkdirSync(path.join(expo, "bin"), { recursive: true });
    fs.writeFileSync(path.join(expo, "package.json"), "{}");
    fs.writeFileSync(path.join(expo, "bin", "cli"), "");
    const PRO = { identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro", name: "iPhone 18 Pro", family: "iphone" as const };
    const prefs = createApplePlanPrefsStore({ db });
    const resolver = createApplePlanResolver({
      projectId: at.projectId, projectRoot: app, resolveLaneRoot: async () => app, prefs, where: at.service,
      probeHost: async () => ({ platform: "darwin", readiness: "ready", machineName: "Studio", xcodeVersion: "27.0" }),
      probeFleet: async () => [],
      checkExpoGo: async () => ({
        appStoreSdk: 54, projectSdk: 54, compatible: true, fromCache: true, offline: false, options: [], reason: "",
      }),
      readSimulatorModels: async () => ({ runtimes: [{ identifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-0", name: "iOS 27.0", version: "27.0", platform: "iOS", deviceTypes: [PRO] }], lastDeviceType: null }),
    });
    const model = () => prefs.getPreferences({ projectId: at.projectId }).projectDefaults.sim_model?.value;
    for (const [chat, answer, saved] of [["main", "com.apple.CoreSimulator.SimDeviceType.iPhone-Gone", undefined], ["next", PRO.identifier, PRO.identifier]] as const) {
      const plan = resolver.plan({ intent: "preview", targetPreference: "here", ask: true, laneId: "L1", chatSessionId: chat });
      const card = await at.card(chat);
      expect(readApplePlanCard(card.request)?.simulatorModel?.choices.map((choice) => choice.id)).toEqual([PRO.identifier]);
      await card.answer({ ...pick("local-mac", "chat"), [APPLE_PLAN_SIM_MODEL_QUESTION_ID]: [answer] });
      await expect(plan).resolves.toMatchObject({ mode: "auto", targetPreference: "here", chosen: { optionId: "local-mac", source: "user-card" } });
      expect(model()).toBe(saved);
    }
    const preview = (change = false, ask = true) => resolver.plan({ intent: "preview", ask, change, laneId: "L1", chatSessionId: "next" });
    await expect(preview()).resolves.toMatchObject({ mode: "auto" });
    expect(at.cards).toHaveLength(2);
    const dismiss = preview(true);
    (await at.card("next")).close();
    await expect(dismiss).resolves.toMatchObject({ answerWait: { state: "closed" } });
    await expect(preview()).resolves.toMatchObject({ mode: "auto", chosen: { optionId: "local-mac", source: "saved-pref" } });
    await expect(preview(false, false)).resolves.toMatchObject({ mode: "auto", chosen: { optionId: "local-mac" } });
    at.service.host.onPersonMessage("next");
    // Only a refusal suspends the saved option.
    const change = preview(true);
    await (await at.card("next")).answer(null);
    await expect(change).resolves.toMatchObject({ chosen: { declined: true } });
    await expect(preview()).resolves.toMatchObject({ chosen: { declined: true } });
    await expect(preview(false, false)).resolves.toMatchObject({ mode: "ask", chosen: null });
    at.service.host.personChose({ sessionId: "next", kind: "ios", source: { kind: "here" } });
    await expect(preview()).resolves.toMatchObject({ mode: "auto", chosen: { optionId: "local-mac" } });

    // An explicit Expo Go choice survives restart and cannot grant Mac access.
    const offer = preview(true);
    const expoCard = await at.card("next");
    expect(readApplePlanCard(expoCard.request)?.options.find((entry) => entry.id === "expo-go-phone")?.place).toBe("expo-go-phone");
    await expoCard.answer(pick("expo-go-phone", "chat"));
    await expect(offer).resolves.toMatchObject({ chosen: { optionId: "expo-go-phone" } });
    at.chatHolds.set("next:android", { state: "no", until: null });
    const resumed = setUp({ restartOf: at });
    await expect(resumed.service.host.askNow({ sessionId: "next", kind: "android" })).resolves.toMatchObject({ state: "no" });
    expect(resumed.service.resolve({ kind: "ios", chatSessionId: "next", laneId: "L1" })).toMatchObject({ place: "expo-go-phone", scope: "chat" });
    const run = resumed.use("next", `machine:${STUDIO}`);
    await (await resumed.card("next")).answer(null);
    await expect(run).resolves.toBe("device_pick_no");

    // After a restart: closing is not a No, empty answers throw, and answering saves the offered simulator model.
    const savedModels: string[] = [];
    const afterRestart = setUp({ saveSimulatorModel: (_line, id) => { savedModels.push(id); } });
    const restoredReq = at.cards[0]!.request;
    await afterRestart.service.host.answerAfterRestart("main", restoredReq, "closed");
    await expect(afterRestart.use("main", "cloud-iphone")).resolves.toBe("device_pick_closed");
    await expect(afterRestart.service.host.answerAfterRestart("main", restoredReq, {})).rejects.toThrow(/Pick one of the places/);
    await afterRestart.service.host.answerAfterRestart("main", restoredReq, { ...pick("local-mac", "chat"), [APPLE_PLAN_SIM_MODEL_QUESTION_ID]: [PRO.identifier] });
    expect(savedModels).toEqual([PRO.identifier]);
  });

  it("persists No across restarts over wider picks, keeps root-lane precedence for cross-lane helpers, and inherits parent picks for tracked CLI helpers", async () => {
    // 1. A No hold survives a restart and blocks even when a wider lane pick exists.
    const beforeRestart = setUp();
    beforeRestart.store.save({ kind: "ios", chatSessionId: "main", laneId: "L1" }, { place: `machine:${STUDIO}`, label: "Mac Studio", price: null }, "lane", "device-picker");
    const ask = beforeRestart.service.host.askNow({ sessionId: "main", kind: "ios", change: true, why: "Xcode outdated" });
    await (await beforeRestart.card()).answer(null);
    await expect(ask).resolves.toMatchObject({ state: "no" });
    const afterRestart = setUp({ restartOf: beforeRestart });
    await expect(afterRestart.use("main", `machine:${STUDIO}`)).resolves.toBe("device_pick_no");
    await expect(afterRestart.use("helper", `machine:${STUDIO}`)).resolves.toBe("device_pick_no");
    await expect(afterRestart.service.host.askNow({ sessionId: "main", kind: "ios" })).resolves.toMatchObject({ state: "no" });
    afterRestart.service.host.personChose({ sessionId: "main", kind: "ios", source: { kind: "machine", machineKey: STUDIO, machineName: "Mac Studio" } });
    await expect(afterRestart.use("main", `machine:${STUDIO}`)).resolves.toBe("runs");

    // 2. A helper in another lane follows its root conversation's lane pick, not its own lane's older pick.
    const crossLane = setUp({ lanes: { main: "L1", helper: "L2" } });
    crossLane.store.save({ kind: "ios", chatSessionId: "main", laneId: "L1" }, { place: `machine:${STUDIO}`, label: "Mac Studio", price: null }, "lane", "device-picker");
    crossLane.store.save({ kind: "ios", chatSessionId: "far", laneId: "L2" }, { place: "cloud-iphone", label: "DAEX Cloud iPhone", price: null }, "lane", "device-picker");
    expect(crossLane.service.resolve({ kind: "ios", chatSessionId: "helper", laneId: "L2" })).toMatchObject({ place: `machine:${STUDIO}`, scope: "lane" });
    await expect(crossLane.use("helper", "cloud-iphone")).resolves.toBe("device_pick_elsewhere");

    // 3. A tracked CLI helper inherits its parent chat's pick via session.orchestrationParentSessionId even when chat state has no entry for the CLI helper.
    const parentPicks = new Map<string, DevicePick>([
      ["main:ios", { place: `machine:${STUDIO}`, label: "Mac Studio", price: null, at: new Date().toISOString() }],
    ]);
    const sessions: Record<string, { laneId: string; toolType: string; orchestrationParentSessionId?: string }> = {
      main: { laneId: "L1", toolType: "claude-chat" },
      "cli-helper": { laneId: "L1", toolType: "claude-cli", orchestrationParentSessionId: "main" },
    };
    const runtime = createDevicePicks({
      projectId: `runtime-cli-${++projects}`,
      db,
      chats: {
        getSessionOrchestrationParentId: () => null,
        getChatDevicePick: (id: string, kind: DevicePickKind) => parentPicks.get(`${id}:${kind}`) ?? null,
        setChatDevicePick: (id: string, kind: DevicePickKind, value: DevicePick | null) => { if (value) parentPicks.set(`${id}:${kind}`, value); else parentPicks.delete(`${id}:${kind}`); },
        getChatDevicePickHold: () => null,
        setChatDevicePickHold: () => {},
        closeStaleDeviceCards: () => {},
        openDeviceCards: () => [],
        respondToDaexCard: async () => ({}),
        tellAgentAnswer: () => {},
        queueAgentNote: () => {},
        getActiveTurnId: () => null,
        getSessionSummary: async () => null,
        emitAdeCard: async () => {},
        getDevicePickLine: () => null,
        setDevicePickHost: () => {},
      } as unknown as Parameters<typeof createDevicePicks>[0]["chats"],
      session: (id) => sessions[id] ?? null,
      requestChatInput: null,
      accountSettings: null,
      selfKey: () => SELF,
      computers: async () => [],
      cloudStatus: async () => null,
      ownCloud: async () => ({ linux: null, mac: null }),
      androidHere: async () => null,
      iphonePlaces: async () => [],
      analytics: null,
      warn: () => {},
    });
    expect(runtime.resolve({ kind: "ios", chatSessionId: "cli-helper", laneId: "L1" })).toMatchObject({ place: `machine:${STUDIO}`, scope: "chat" });
    await expect(runtime.authorize({ kind: "ios", chatSessionId: "cli-helper", laneId: "L1", target: "here" })).rejects.toThrow(new RegExp(`--machine ${STUDIO}`));
  });

  it("offers only the other OS on a cloud computer, at the price with no ads, after the person's own Mac", () => {
    const cloud = {
      hours: { left: 10, extraHours: { enabled: false } },
      computers: { inUse: 1, awake: 1, limit: 3 },
      mac: { label: "Mac", shape: "", ratePerMinute: 0.5, creditsPerMinute: 4, rate: "4 credits a minute with ads · 5 with no ads" },
      sizes: [
        { id: "large", label: "Large", kind: "full", cpu: 4, memoryGb: 16, hoursRate: 2.5, usesHours: true, isDefault: false },
      ],
      pricing: {
        creditScale: 10,
        ads: { available: true, on: true, discountPct: 20 },
        sizes: [{ id: "large", price: "20 credits an hour with ads · 25 with no ads" }],
        computers: [],
        iphone: null,
      },
    } as unknown as CloudAccountStatus;
    const places = (hostCloudOs: "linux" | "mac", kind: "mac" | "android") => listDevicePlaces({
      kind,
      here: { able: kind === "mac" && hostCloudOs === "mac", setUp: false, name: "Cloud", machineKey: SELF },
      computers: [{ machineKey: STUDIO, name: "Mac Studio", platform: "darwin", online: true, isSelf: false, isCloud: false }],
      cloud,
      ownCloud: { linux: null, mac: null },
      hostCloudOs,
    });
    const placeIds = (hostCloudOs: "linux" | "mac", kind: "mac" | "android") => places(hostCloudOs, kind).map((entry) => entry.place);
    const priceKey = (hostCloudOs: "linux" | "mac", kind: "mac" | "android", place: string) =>
      places(hostCloudOs, kind).find((entry) => entry.place === place)?.priceKey;

    expect(placeIds("linux", "mac")).toEqual([`machine:${STUDIO}`, "cloud-mac"]);
    expect(priceKey("linux", "mac", "cloud-mac")).toBe("credits|5|5 credits a minute");
    expect(placeIds("linux", "android")).not.toContain("cloud-linux");
    expect(placeIds("mac", "android")).toContain("cloud-linux");
    expect(priceKey("mac", "android", "cloud-linux")).toContain("25 credits an hour");
    expect(placeIds("mac", "mac")).not.toContain("cloud-mac");
  });

  it("waits once across a planned preview and a busy launch, then wakes the chat without another card or a Cloud lookup", async () => {
    vi.useFakeTimers();
    try {
      const busy = { allow: false, reason: "busy", busy: true } as const;
      const probe = vi.fn().mockResolvedValueOnce(busy).mockResolvedValue({ allow: true });
      const at = setUp({ recheckPeer: probe });
      const saved = { place: `machine:${STUDIO}`, label: "Mac Studio", at: new Date(Date.now() - SAVED_PEER_PICK_GRACE_MS - 1).toISOString() };
      at.chatPicks.set("main:ios", saved);
      const target = { chatSessionId: "main", laneId: "L1", kind: "ios" } as const;
      // Dismissing Change before the load check preserves the saved computer.
      const change = at.service.host.askNow({ sessionId: "main", kind: "ios", change: true, why: "See alternatives" });
      (await at.card()).close();
      await expect(change).resolves.toMatchObject({ state: "closed" });
      const readsBeforeWait = at.state.reads;
      const message = at.service.waitForRoom(target, { ...saved, scope: "chat" }, "Mac Studio is busy.", "daex apple plan preview --ask");
      expect(message).toContain("devices ask ios --change");
      await expect(at.use("main", saved.place, { peerAction: "launch", alwaysAllowed: async () => busy })).resolves.toBe("device_pick_cooling");
      for (const peerAction of ["tap", "tapElement", "fillElement", "swipe"]) {
        await expect(at.use("main", saved.place, { peerAction, alwaysAllowed: async () => busy })).resolves.toBe("runs");
      }
      await expect(at.use("main", saved.place, { peerAction: "typeText", alwaysAllowed: async () => true })).resolves.toBe("runs");
      await expect(at.use("main", saved.place, { peerAction: "deviceStart", alwaysAllowed: async () => busy })).resolves.toBe("device_pick_cooling");
      expect(at.cards).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(probe).toHaveBeenCalledTimes(1);
      expect(probe).toHaveBeenCalledWith(STUDIO, "ios");
      expect(at.told).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(probe).toHaveBeenCalledTimes(2);
      expect(at.told).toHaveLength(1);
      expect(at.told[0]).toContain("daex apple plan preview --ask");
      expect(at.state.reads).toBe(readsBeforeWait);
      expect(at.cards).toHaveLength(1);
      await expect(at.use("main", saved.place, { alwaysAllowed: async () => ({ allow: true }) })).resolves.toBe("runs");
    } finally {
      vi.useRealTimers();
    }
  });

  it("respects a Stop during the initial check and shares active probes without sharing chat authorization", async () => {
    vi.useFakeTimers();
    try {
      const busy = { allow: false, reason: "busy", busy: true } as const;
      let finish!: (result: { allow: boolean }) => void;
      const read = vi.fn(() => new Promise<{ allow: boolean }>((resolve) => { finish = resolve; }));
      const at = setUp({ recheckPeer: read });
      const saved = { place: `machine:${STUDIO}`, label: "Mac Studio", at: new Date(0).toISOString() };
      for (const id of ["main", "next", "far"]) at.chatPicks.set(`${id}:ios`, saved);
      const pending = at.use("main", saved.place, { alwaysAllowed: async () => busy });
      const tap = at.use("main", saved.place, { peerAction: "tapElement", alwaysAllowed: async () => busy });
      at.service.host.cancelPeerWaits!("main");
      await pending;
      await expect(tap).resolves.toBe("device_pick_elsewhere");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(read).not.toHaveBeenCalled();

      at.automations.add("far");
      await expect(at.use("far", saved.place, { alwaysAllowed: async () => busy })).resolves.toBe("device_pick_cooling");
      for (const id of ["main", "next"]) {
        await expect(at.use(id, saved.place, { alwaysAllowed: async () => busy })).resolves.toBe("device_pick_cooling");
      }
      await vi.advanceTimersByTimeAsync(15_000);
      expect(read).toHaveBeenCalledTimes(1);
      at.service.host.cancelPeerWaits!("next");
      finish({ allow: true });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(at.told).toHaveLength(1);
      expect(at.told[0]).toMatch(/^main:/);
      expect(at.cards).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps waiting if the person just looks at alternatives, but cancels on No", async () => {
    vi.useFakeTimers();
    try {
      for (const decline of [false, true]) {
        const probe = vi.fn().mockResolvedValueOnce({ reason: "health_unavailable", allow: false }).mockResolvedValue({ allow: true });
        const at = setUp({ recheckPeer: probe });
        const saved = { place: `machine:${STUDIO}`, label: "Mac Studio", at: new Date(0).toISOString() };
        at.chatPicks.set("main:ios", saved);
        await expect(at.use("main", saved.place, { alwaysAllowed: async () => ({ allow: false, reason: "busy", busy: true }) })).resolves.toBe("device_pick_cooling");
        const choice = at.service.host.askNow({ sessionId: "main", kind: "ios", change: true, why: "See alternatives" });
        await vi.advanceTimersByTimeAsync(15_000);
        expect(at.open("main")).toHaveLength(1);
        expect(probe).not.toHaveBeenCalled();
        if (decline) await at.cards[0]!.answer(null);
        else at.cards[0]!.close();
        expect((await choice).state).toBe(decline ? "no" : "closed");
        if (!decline) {
          at.state.otherMac = "Another Mac";
          await at.service.host.set({ sessionId: "main", kind: "ios", place: `machine:${OTHER_STUDIO}`, scope: "lane", when: "next" });
          expect(at.chatPicks.get("main:ios")?.at).toBe(saved.at);
          expect(at.service.host.pickFor("next", "ios")?.place).toBe(`machine:${OTHER_STUDIO}`);
        }
        await vi.advanceTimersByTimeAsync(90_000);
        expect(at.cards).toHaveLength(1);
        expect(probe).toHaveBeenCalledTimes(decline ? 0 : 2);
        expect(at.told).toHaveLength(decline ? 0 : 1);
        if (!decline) await expect(at.use("main", saved.place, { alwaysAllowed: async () => true })).resolves.toBe("runs");
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops outstanding health reads after Stop or a new pick and never resumes on revoked access", async () => {
    vi.useFakeTimers();
    try {
      for (const action of ["stop", "switch", "revoke"]) {
        let finish!: (result: { allow: boolean }) => void;
        const at = setUp({ recheckPeer: () => new Promise((resolve) => { finish = resolve; }) });
        const saved = { place: `machine:${STUDIO}`, label: "Mac Studio", at: new Date(0).toISOString() };
        at.chatPicks.set("main:ios", saved);
        await expect(at.use("main", saved.place, { alwaysAllowed: async () => ({ allow: false, reason: "busy", busy: true }) })).resolves.toBe("device_pick_cooling");
        await vi.advanceTimersByTimeAsync(15_000);
        if (action === "stop") at.service.host.cancelPeerWaits!("main");
        if (action === "switch") at.chatPicks.set("main:ios", { ...saved, place: "here" });
        finish({ allow: action !== "revoke" });
        await vi.advanceTimersByTimeAsync(120_000);
        expect(at.cards).toHaveLength(0);
        if (action === "revoke") {
          expect(at.told).toHaveLength(1);
          expect(at.told[0]).toContain("Nothing ran");
        } else expect(at.told).toHaveLength(0);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("auto-allows healthy local peers with friendly label, yields to No/conflicts, surfaces busy notice, and saves opt-in only when checked", async () => {
    const savedAlwaysAllow: string[] = [];
    const at = setUp({
      canAlwaysAllowStudio: true,
      onAlwaysAllowChecks: (machineKey) => { savedAlwaysAllow.push(machineKey); },
    });

    // 1. Healthy local peer auto-allows without opening a card and posts friendly targetLabel ("Mac Studio").
    await expect(at.use("main", `machine:${STUDIO}`, {
      targetLabel: "Mac Studio",
      alwaysAllowed: async () => ({ allow: true }),
    })).resolves.toBe("runs");
    expect(at.cards).toHaveLength(0);
    const posted = [...at.lines.values()];
    expect(posted).toHaveLength(1);
    expect(JSON.stringify(posted[0])).toContain("Mac Studio");
    expect(JSON.stringify(posted[0])).not.toContain(`"label":"machine:${STUDIO}"`);

    // 2. Busy local peer asks with the live-load notice on the card.
    const busyRun = at.use("far", `machine:${STUDIO}`, {
      targetLabel: "Mac Studio",
      alwaysAllowed: async () => ({ allow: false, notice: "Mac Studio looks busy right now (CPU 92%, 2 active builds)." }),
    });
    const busyCard = await at.card("far");
    expect(readApplePlanCard(busyCard.request)?.where?.notice).toContain("CPU 92%");

    // 3. Declining (No) holds even when alwaysAllowed would later return allow: true.
    await busyCard.answer(null);
    await expect(busyRun).resolves.toBe("device_pick_no");
    await expect(at.use("far", `machine:${STUDIO}`, {
      targetLabel: "Mac Studio",
      alwaysAllowed: async () => ({ allow: true }),
    })).resolves.toBe("device_pick_no");

    // 4. Plain Yes does NOT call onAlwaysAllowChecks; checking the explicit opt-in checkbox DOES.
    const plainYes = at.use("plain", `machine:${STUDIO}`, { alwaysAllowed: async () => ({ allow: false }) });
    const plainCard = await at.card("plain");
    await plainCard.answer(pick(`machine:${STUDIO}`, "chat"));
    await expect(plainYes).resolves.toBe("runs");
    expect(savedAlwaysAllow).toEqual([]);

    const optInRun = at.use("next", `machine:${STUDIO}`, { alwaysAllowed: async () => ({ allow: false }) });
    const optInCard = await at.card("next");
    await optInCard.answer({
      ...pick(`machine:${STUDIO}`, "lane"),
      [APPLE_PLAN_ALWAYS_ALLOW_QUESTION_ID]: [APPLE_PLAN_ALWAYS_ALLOW_VALUE],
    });
    await expect(optInRun).resolves.toBe("runs");
    expect(savedAlwaysAllow).toEqual([STUDIO]);

    // 5. kind === "mac" NEVER saves onAlwaysAllowChecks even if an answer supplies the checkbox field.
    const macRun = at.service.authorize({
      kind: "mac",
      chatSessionId: "main",
      laneId: "L1",
      target: `machine:${STUDIO}`,
      alwaysAllowed: async () => ({ allow: false }),
    }).then(() => "runs", (error: Error & { code?: string }) => error.code ?? error.message);
    const macCard = await at.card("main");
    await macCard.answer({
      ...pick(`machine:${STUDIO}`, "chat"),
      [APPLE_PLAN_ALWAYS_ALLOW_QUESTION_ID]: [APPLE_PLAN_ALWAYS_ALLOW_VALUE],
    });
    await expect(macRun).resolves.toBe("runs");
    expect(savedAlwaysAllow).toEqual([STUDIO]);

    // 6. H3: A saved free-machine pick yields if checks were turned OFF after the pick (settingRevokedAtMs > saved.at).
    const revokedRun = at.use("next", `machine:${STUDIO}`, {
      alwaysAllowed: async () => ({ allow: false, settingRevokedAtMs: Date.now() + 60_000 }),
    });
    const revokedCard = await at.card("next");
    await revokedCard.answer(null);
    await expect(revokedRun).resolves.toBe("device_pick_no");

    // 7. M2: Post-restart card recovery (`answerAfterRestart`) also persists the explicit opt-in checkbox.
    const restarted = setUp({
      canAlwaysAllowStudio: true,
      onAlwaysAllowChecks: (machineKey) => { savedAlwaysAllow.push(`restarted:${machineKey}`); },
    });
    void restarted.use("main", `machine:${STUDIO}`, { alwaysAllowed: async () => ({ allow: false }) });
    const pendingCard = await restarted.card("main");
    await restarted.service.host.answerAfterRestart("main", pendingCard.request, {
      ...pick(`machine:${STUDIO}`, "lane"),
      [APPLE_PLAN_ALWAYS_ALLOW_QUESTION_ID]: [APPLE_PLAN_ALWAYS_ALLOW_VALUE],
    });
    expect(savedAlwaysAllow).toContain(`restarted:${STUDIO}`);
  });

  it("resolveMobilePlan & evaluatePeerAutoChecks fail closed on broken probes (H1), unavailable vs unsupported (H2), and cold settings (H4)", () => {
    // H1: Failed stats/pressure probes (0 totalBytes / 0 cores / missing readings) NEVER qualify as healthy.
    expect(buildUsableMachineHealthSnapshot({ stats: null, pressure: null })).toBeNull();
    expect(assessMachineLoad({
      at: Date.now(),
      memory: { level: "ok", reasons: [], availableBytes: null, totalBytes: 0 },
      cpu: { busyPercent: null, cores: 0 },
      disk: null, power: null, builds: null, bootedSimulators: null,
    })).toBeNull();

    // H2 + H4: Cold unhydrated settings (`loaded: false`) fail closed; modern `unavailable` probe fails closed
    // even when explicit ON; only genuine older peer (`unsupported`) honors explicit ON.
    const baseEval = {
      verifiedOwn: true, isCloud: false, ownRunner: false, hostIsCloud: false,
      domain: "ios_simulator", kind: "ios" as const, machineName: "Mac Studio",
    };
    expect(evaluatePeerAutoChecks({
      ...baseEval,
      setting: { loaded: false, allowed: true, explicit: true, updatedAtMs: null },
      health: { status: "unsupported" },
    }).allow).toBe(false);
    expect(evaluatePeerAutoChecks({
      ...baseEval,
      setting: { loaded: true, allowed: true, explicit: true, updatedAtMs: null },
      health: { status: "unavailable", reason: "timeout" },
    }).allow).toBe(false);
    expect(evaluatePeerAutoChecks({
      ...baseEval,
      setting: { loaded: true, allowed: true, explicit: true, updatedAtMs: null },
      health: { status: "unsupported" },
    }).allow).toBe(true);
    expect(evaluatePeerAutoChecks({
      ...baseEval,
      setting: { loaded: true, allowed: true, explicit: false, updatedAtMs: null },
      health: { status: "unsupported" },
    }).allow).toBe(false);

    const healthyHealth = {
      at: Date.now(),
      memory: { level: "ok" as const, reasons: [], availableBytes: 32 * 1024 ** 3, totalBytes: 64 * 1024 ** 3 },
      cpu: { busyPercent: 12, cores: 16 },
      disk: { freeBytes: 200 * 1024 ** 3, totalBytes: 1000 * 1024 ** 3 },
      power: { hasBattery: false, onBattery: false, batteryPercent: null },
      builds: [],
      bootedSimulators: 0,
    };
    const busyHealth = {
      ...healthyHealth,
      memory: { level: "warn" as const, reasons: ["available" as const], availableBytes: 1.5 * 1024 ** 3, totalBytes: 64 * 1024 ** 3 },
      builds: [{ tool: "xcodebuild", count: 2 }],
    };
    const makeFacts = (peer: RawPeerMacFact): MobilePlanFacts => ({
      host: {
        readiness: "windows", platform: "win32", isCloudHost: false, asleepCloudLinux: false,
        machineKey: "win-pc", machineName: "Windows PC", xcodeVersion: null, iosSdkVersion: null,
        hasLaneSimulator: false, laneSimulatorUdid: null, detail: null,
      },
      surface: { kind: "desktop-host", interactive: true, chatSessionId: "chat-1" },
      fleet: { ageMs: 0, stale: false, peers: rankPeerMacs([peer], null) },
      cloudIphone: {
        ageMs: 0, stale: false, available: true, kindA: "ok", kindB: "ok",
        ratePerMin: 5, rateLabel: "5 credits/min", creditsLeft: 120, planRulesId: "paid",
        slotHolder: null, humanHoldActive: false, reason: null,
      },
      app: {
        root: "/repo/app", stack: "swiftui-xcode", platformTargets: ["ios"], bundleIdentifier: "com.example.app",
        expoSdkMajor: null, dynamicConfigState: "none",
        capabilities: { push: false, iap: false, appGroups: false, widgets: false, icloud: false },
        capabilityEvidence: [], existingTooling: { easJson: false, matchfile: false },
        candidateTargets: [], minXcodeVersion: null, reasons: [],
      },
      asc: {
        connected: true, offHere: false, teamCount: 1, boundTeamId: "T1", boundTeamName: "Acme",
        defaultTeamId: "T1", defaultTeamName: "Acme", role: "admin", multiTeamUnbound: false,
      },
      preferences: { chatOverride: { ios: null }, laneDefaults: {}, projectDefaults: {}, resolved: {}, offlineFallbackNotice: null },
      physicalIphone: { available: false, devices: [], savedUdid: null },
      spendConsent: { active: false, scope: null, resource: null, capMinutesPerDay: null, usedMinutesToday: null, withinCap: false, expiresAt: null, expired: false },
    });
    const healthyPeer: RawPeerMacFact = {
      machineKey: "studio", name: "Mac Studio", online: true, isCloudMac: false,
      verifiedOwn: true, checksLoaded: true, checksAllowed: true, checksAllowedExplicit: true, health: healthyHealth,
    };

    const autoPlan = resolveMobilePlan({ intent: "preview", ask: true, facts: makeFacts(healthyPeer) });
    expect(autoPlan.mode).toBe("auto");
    expect(autoPlan.chosen?.optionId).toBe("peer-mac:studio");

    expect(resolveMobilePlan({ intent: "preview", change: true, facts: makeFacts(healthyPeer) }).mode).toBe("ask");

    const busyPlan = resolveMobilePlan({ intent: "preview", ask: true, facts: makeFacts({ ...healthyPeer, health: busyHealth }) });
    expect(busyPlan.mode).toBe("ask");
    expect(busyPlan.why).toMatch(/busy|memory|build/i);

    const optedOut = resolveMobilePlan({ intent: "preview", ask: true, facts: makeFacts({ ...healthyPeer, checksLoaded: true, checksAllowed: false, checksAllowedExplicit: true }) });
    expect(optedOut.mode).toBe("ask");
    expect(optedOut.options.find((o) => o.id === "peer-mac:studio")?.canAlwaysAllowChecks).toBe(true);

    // M2: Cold/unhydrated settings (`checksLoaded: false, checksAllowed: false`) must NOT offer the opt-in checkbox.
    const coldSetting = resolveMobilePlan({ intent: "preview", ask: true, facts: makeFacts({ ...healthyPeer, checksLoaded: false, checksAllowed: false }) });
    expect(coldSetting.mode).toBe("ask");
    expect(coldSetting.options.find((o) => o.id === "peer-mac:studio")?.canAlwaysAllowChecks).toBeFalsy();

    for (const untrusted of [{ ...healthyPeer, verifiedOwn: false }, { ...healthyPeer, isCloudMac: true, verifiedOwn: false }]) {
      const plan = resolveMobilePlan({ intent: "preview", ask: true, facts: makeFacts(untrusted) });
      expect(plan.mode).toBe("ask");
      expect(plan.options.find((o) => o.id === "peer-mac:studio")?.canAlwaysAllowChecks).toBeFalsy();
    }

    // H1: Partial memory-pressure probe failure (`pressure: null` with 64 MiB free / 16 GiB RAM) fails closed, never healthy.
    expect(buildUsableMachineHealthSnapshot({
      stats: {
        memory: { totalBytes: 16 * 1024 ** 3, availableBytes: 64 * 1024 ** 2 },
        cpu: { cores: 8, busyPercent: 10 },
      },
      pressure: null,
    })).toBeNull();
    expect(assessMachineLoad({
      ...healthyHealth,
      memory: { level: "ok", reasons: [], totalBytes: 16 * 1024 ** 3, availableBytes: 64 * 1024 ** 2 },
    })?.status).toBe("critical");

    // L3: Malformed optional measurement collections (`builds`, `disk`, `power`, `bootedSimulators`) are rejected.
    expect(isMachineHealthSnapshot({ ...healthyHealth, builds: [{ tool: "", count: 1 }] })).toBe(false);
    expect(isMachineHealthSnapshot({ ...healthyHealth, builds: [{ tool: "xcodebuild", count: -1 }] })).toBe(false);
    expect(isMachineHealthSnapshot({ ...healthyHealth, builds: "bad" })).toBe(false);
    expect(isMachineHealthSnapshot({ ...healthyHealth, disk: { freeBytes: -1, totalBytes: 100 } })).toBe(false);
    expect(isMachineHealthSnapshot({ ...healthyHealth, power: { hasBattery: true, onBattery: true, batteryPercent: 150 } })).toBe(false);

    // H2: Unchecked approval while OFF + later busy computes `busy` and honors negative eligibility past grace.
    const t0 = Date.parse("2026-12-26T12:00:00.000Z");
    const offAndBusy = evaluatePeerAutoChecks({
      verifiedOwn: true,
      isCloud: false,
      ownRunner: false,
      hostIsCloud: false,
      domain: "ios_simulator",
      kind: "ios",
      machineName: "Mac Studio",
      setting: { loaded: true, allowed: false, explicit: true, updatedAtMs: t0 - 60_000 },
      health: { status: "available", health: busyHealth },
    });
    expect(offAndBusy.allow).toBe(false);
    expect(offAndBusy.busy).toBe(true);
    expect(offAndBusy.reason).toBe("setting_off");
    expect(evaluateSavedPeerPick({
      decision: offAndBusy,
      savedAtMs: t0,
      nowMs: t0 + 30_000,
      machineName: "Mac Studio",
    }).reuse).toBe(true);
    const pastGrace = evaluateSavedPeerPick({
      decision: offAndBusy,
      savedAtMs: t0,
      nowMs: t0 + SAVED_PEER_PICK_GRACE_MS + 1_000,
      machineName: "Mac Studio",
    });
    expect(pastGrace.reuse).toBe(false);
    expect(pastGrace.notice).toMatch(/busy/i);
    // Health unavailable past grace also fails closed.
    const unavailableHealthDecision = evaluatePeerAutoChecks({
      verifiedOwn: true,
      isCloud: false,
      ownRunner: false,
      hostIsCloud: false,
      domain: "ios_simulator",
      kind: "ios",
      machineName: "Mac Studio",
      setting: { loaded: true, allowed: true, explicit: false, updatedAtMs: null },
      health: { status: "unavailable", reason: "timeout" },
    });
    expect(evaluateSavedPeerPick({
      decision: unavailableHealthDecision,
      savedAtMs: t0,
      nowMs: t0 + SAVED_PEER_PICK_GRACE_MS + 1_000,
      machineName: "Mac Studio",
    }).reuse).toBe(false);
  });

  it("propagates saved pick timestamps into Apple replanning (H3) and revalidates cached fleet ownership (M1)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ade-apple-r2-"));
    try {
      const appDir = path.join(tmp, "App.xcodeproj");
      fs.mkdirSync(appDir, { recursive: true });
      fs.writeFileSync(
        path.join(appDir, "project.pbxproj"),
        `// !$*UTF8*$!
{
  objects = {
    ROOT = { isa = PBXProject; targets = (APP); };
    APP = { isa = PBXNativeTarget; name = App; productType = "com.apple.product-type.application"; buildConfigurationList = APPLIST; };
    APPLIST = { isa = XCConfigurationList; buildConfigurations = (APPRELEASE); };
    APPRELEASE = { isa = XCBuildConfiguration; name = Release; buildSettings = { SDKROOT = iphoneos; PRODUCT_BUNDLE_IDENTIFIER = dev.daex.app; }; };
  };
  rootObject = ROOT;
}
`,
      );
      const prefs = createApplePlanPrefsStore({ db });
      let currentNowMs = Date.parse("2026-12-26T15:00:00.000Z");
      const healthyHealth = {
        at: currentNowMs,
        memory: { level: "ok" as const, reasons: [], availableBytes: 24 * 1024 ** 3, totalBytes: 64 * 1024 ** 3 },
        cpu: { busyPercent: 12, cores: 12 },
        disk: { freeBytes: 200 * 1024 ** 3, totalBytes: 1000 * 1024 ** 3 },
        power: { hasBattery: false, onBattery: false, batteryPercent: null },
        builds: [],
        bootedSimulators: 0,
      };
      let fleetCallCount = 0;
      let peerState: RawPeerMacFact = {
        machineKey: "studio",
        name: "Mac Studio",
        online: true,
        isCloudMac: false,
        verifiedOwn: true,
        checksLoaded: true,
        checksAllowed: false,
        checksAllowedExplicit: true,
        checksUpdatedAtMs: currentNowMs - 60_000,
        health: healthyHealth,
        healthProbe: { status: "available", health: healthyHealth },
      };
      let currentPick: { place: string; scope: "chat"; label: string; price: null; at: string } | null = {
        place: "peer-mac:studio",
        scope: "chat",
        label: "Mac Studio",
        price: null,
        at: new Date(currentNowMs).toISOString(),
      };
      const resolver = createApplePlanResolver({
        projectId: "p-r2",
        projectRoot: tmp,
        prefs,
        now: () => new Date(currentNowMs),
        probeHost: async () => ({
          platform: "win32",
          readiness: "windows",
          isCloudHost: false,
          machineKey: "win-pc",
          machineName: "Windows PC",
        }),
        probeFleet: async () => {
          fleetCallCount += 1;
          return [peerState];
        },
        probeCloudIphone: async () => ({
          available: false,
          kindA: "ok",
          kindB: "ok",
          ratePerMin: null,
          rateLabel: null,
          creditsLeft: null,
          planRulesId: null,
          slotHolder: null,
          humanHoldActive: false,
          reason: "off",
        }),
        where: {
          resolve: () => currentPick,
          getHoldState: async () => null,
          peerWaitGeneration: () => 0,
          waitForRoom: (_target, _pick, notice) => notice,
          ask: async () => ({ state: "no" as const, message: "declined" }),
          noteUse: () => undefined,
          isAutomationRun: async () => false,
        },
      });

      // 1. Immediate replan after explicit unchecked approval while OFF -> within 2m grace, reuses without re-asking.
      const immediate = await resolver.plan({ intent: "preview", ask: false, chatSessionId: "c1" });
      expect(immediate.mode).toBe("auto");
      expect(immediate.chosen?.optionId).toBe("peer-mac:studio");
      expect(immediate.facts.preferences.resolved.sim_target?.at).toBe(currentPick.at);

      // 1b. H1: Ownership loss just 6 seconds after a FRESH pick (still INSIDE 2m grace!) MUST ask, never auto!
      const callsBeforeFreshLoss = fleetCallCount;
      currentNowMs += 6_000;
      peerState = { ...peerState, verifiedOwn: false };
      const freshLoss = await resolver.plan({ intent: "preview", ask: false, chatSessionId: "c1" });
      expect(fleetCallCount).toBeGreaterThan(callsBeforeFreshLoss);
      expect(freshLoss.mode).toBe("ask");

      // Restore verifiedOwn:true and advance past 2m grace while still OFF -> asks again instead of reusing forever.
      peerState = { ...peerState, verifiedOwn: true };
      currentNowMs += SAVED_PEER_PICK_GRACE_MS + 5_000;
      const afterGrace = await resolver.plan({ intent: "preview", ask: false, chatSessionId: "c1" });
      expect(afterGrace.mode).toBe("ask");
      expect(fleetCallCount).toBeGreaterThanOrEqual(3);

      // 3. M1 + H1: Retain the saved pick while flipping probeFleet to verifiedOwn:false after 6s -> MUST ask, never auto!
      const callsBefore = fleetCallCount;
      currentNowMs += 6_000;
      peerState = { ...peerState, checksAllowed: true, verifiedOwn: false };
      const revalidatedWithSavedPick = await resolver.plan({ intent: "preview", ask: false, chatSessionId: "c1" });
      expect(fleetCallCount).toBeGreaterThan(callsBefore);
      expect(revalidatedWithSavedPick.mode).toBe("ask");

      // Load alone keeps the pick, even when planning headless. Never offer a runnable fallback.
      const hot = { ...healthyHealth, cpu: { cores: 12, busyPercent: 93 } };
      peerState = { ...peerState, verifiedOwn: true, health: hot, healthProbe: { status: "available", health: hot } };
      resolver.invalidateCache();
      const waiting = await resolver.plan({ intent: "preview", ask: true, chatSessionId: "c1" });
      expect(waiting).toMatchObject({ mode: "wait", chosen: null, fallbackOptionId: "stop", answerWait: { state: "cooling" } });
      const readOnly = await resolver.plan({ intent: "preview", ask: false, chatSessionId: "c1" });
      expect(readOnly.mode).toBe("wait");
      expect(readOnly.answerWait).toBeUndefined();
      expect((await resolver.plan({ intent: "preview", ask: false, change: true, chatSessionId: "c1" })).mode).toBe("ask");
      peerState = { ...peerState, health: healthyHealth, healthProbe: { status: "available", health: healthyHealth } };
      resolver.invalidateCache();
      expect((await resolver.plan({ intent: "preview", ask: true, chatSessionId: "c1" })).chosen?.optionId).toBe("peer-mac:studio");

      // Also verify M1 without saved pick: verified ON runs auto, then ownership loss after 6s flips back to ask.
      currentPick = null;
      peerState = { ...peerState, checksAllowed: true, verifiedOwn: true };
      resolver.invalidateCache();
      const freshAuto = await resolver.plan({ intent: "preview", ask: false, chatSessionId: "c1" });
      expect(freshAuto.mode).toBe("auto");
      const callsBefore2 = fleetCallCount;
      currentNowMs += 6_000;
      peerState = { ...peerState, verifiedOwn: false };
      const revalidated = await resolver.plan({ intent: "preview", ask: false, chatSessionId: "c1" });
      expect(fleetCallCount).toBeGreaterThan(callsBefore2);
      expect(revalidated.mode).toBe("ask");

      // 4. M1 (devicePickService): Already-approved running Cloud runner (`approved: true`) with a >2m saved pick continues without re-asking.
      let pickNowMs = currentNowMs;
      const cloudAt = setUp({ now: () => pickNowMs });
      cloudAt.chatPicks.set("cloud-c:ios", {
        place: "cloud-mac",
        label: "DAEX Cloud Mac",
        price: null,
        at: new Date(pickNowMs).toISOString(),
      });
      // 3 minutes later, an already-running approved Cloud runner must NOT be re-asked even if alwaysAllowed is passed.
      pickNowMs += 3 * 60_000;
      await expect(cloudAt.service.authorize({
        kind: "ios",
        chatSessionId: "cloud-c",
        laneId: "L1",
        target: "cloud-mac",
        approved: true,
        alwaysAllowed: async () => ({ allow: false, reason: "not_eligible" }),
      })).resolves.toMatchObject({ picked: true });

      // 5. Non-auto-eligible picks (`mac` / Cloud host) pass `alwaysAllowed: null` so explicit saved picks do not expire at 2m.
      cloudAt.chatPicks.set("mac-c:mac", {
        place: `machine:${STUDIO}`,
        label: "Mac Studio",
        price: null,
        at: new Date(currentNowMs).toISOString(),
      });
      await expect(cloudAt.service.authorize({
        kind: "mac",
        chatSessionId: "mac-c",
        laneId: "L1",
        target: `machine:${STUDIO}`,
        alwaysAllowed: null,
      })).resolves.toMatchObject({ picked: true });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("revokes a wider paid Cloud pick behind a free chatPeers entry on No, and keeps No hold across restarts for non-chat-scoped sessions", async () => {
    // 1. Wider paid Cloud pick (lane scope) shadowed by a free chatPeers chat entry:
    // declining No must revoke the wider paid pick so a subsequent turn asks again instead of silently spending credits.
    const shadowed = setUp();
    shadowed.store.save(
      { kind: "ios", chatSessionId: "main", laneId: "L1" },
      { place: "cloud-iphone", label: "DAEX Cloud iPhone", price: "credits|5|5 credits/min" },
      "lane",
      "plan-ask-card",
    );
    shadowed.chatPicks.set("main:ios", {
      place: `machine:${STUDIO}`,
      label: "Mac Studio",
      price: null,
      chatPeers: [{ place: `machine:${STUDIO}`, label: "Mac Studio", at: new Date().toISOString() }],
      at: new Date().toISOString(),
    });
    const declined = shadowed.service.host.askNow({ sessionId: "main", kind: "ios", change: true, why: "Pick destination" });
    await (await shadowed.card("main")).answer(null);
    await expect(declined).resolves.toMatchObject({ state: "no" });
    // Chat-scoped revocation shadow must replace the free chatPeers entry with price: null.
    expect(shadowed.chatPicks.get("main:ios")).toMatchObject({ place: "cloud-iphone", price: null });

    // Lifting the No hold with a person message must NOT silently authorize paid Cloud spend; it must ask a fresh card.
    shadowed.service.host.onPersonMessage("main");
    const nextRun = shadowed.use("main", "cloud-iphone");
    const freshCard = await shadowed.card("main");
    await freshCard.answer(null);
    await expect(nextRun).resolves.toBe("device_pick_no");

    // 2. Non-chat-scoped session (e.g. tracked CLI where canSavePick is false) with a wider paid Cloud pick:
    // after declining No and restarting, onPersonMessage must NOT lift the No hold over the unrevoked wider paid pick.
    const cli = setUp({ canSavePick: () => false });
    cli.store.save(
      { kind: "ios", chatSessionId: "main", laneId: "L1" },
      { place: "cloud-iphone", label: "DAEX Cloud iPhone", price: "credits|5|5 credits/min" },
      "lane",
      "plan-ask-card",
    );
    const cliDeclined = cli.service.host.askNow({ sessionId: "main", kind: "ios", change: true, why: "Pick destination" });
    await (await cli.card("main")).answer(null);
    await expect(cliDeclined).resolves.toMatchObject({ state: "no" });

    const restartedCli = setUp({
      restartOf: { projectId: cli.projectId, chatPicks: cli.chatPicks, chatHolds: cli.chatHolds, account: cli.account },
      canSavePick: () => false,
    });
    restartedCli.service.host.onPersonMessage("main");
    await expect(restartedCli.use("main", "cloud-iphone")).resolves.toBe("device_pick_no");

    // 3. isAutomationRun failure logs a warning instead of swallowing silently.
    const warnings: Array<{ event: string; data: Record<string, unknown> }> = [];
    const failing = setUp({
      warn: (event, data) => { warnings.push({ event, data }); },
      isAutomationRun: async () => { throw new Error("db unavailable"); },
    });
    await expect(failing.service.host.refuseAgainstPick({
      sessionId: "main",
      kind: "ios",
      source: { kind: "machine", machineKey: STUDIO, machineName: "Mac Studio" },
    })).resolves.toBeUndefined();
    expect(warnings.some((w) => w.event === "device_pick.is_automation_check_failed")).toBe(true);
  });
});
