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
} from "../../../shared/applePlan";
import type { DevicePick, DevicePickHold, DevicePickKind } from "../../../shared/devicePicks";
import type { PendingInputRequest } from "../../../shared/types/chat";
import { isUserOnlyConsentCard } from "../../../shared/types/macDesktop";
import { openFreshKvDb } from "../../../test/freshKvDb";
import { createApplePlanPrefsStore } from "../apple/applePlanPrefs";
import { createApplePlanResolver } from "../apple/applePlanResolver";
import type { CardRequestChatInput } from "../chat/chatCardRequest";
import type { CloudAccountStatus } from "../adeCloud/cloudAccountStatus";
import { createDevicePicks } from "./devicePickRuntime";
import { borrowedMacFact, listDevicePlaces } from "./devicePlaces";
import { createDevicePickService, type DevicePickServiceDeps, type WherePlace } from "./devicePickService";
import { createDevicePickStore } from "./devicePickStore";

const SELF = "5e1f000000000000";
const STUDIO = "57d1000000000000";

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
  restartOf?: { projectId: string; chatPicks: Map<string, DevicePick>; chatHolds?: Map<string, DevicePickHold>; account: Map<DevicePickKind, DevicePick> };
  saveSimulatorModel?: DevicePickServiceDeps["saveSimulatorModel"];
  canSavePick?: (id: string) => boolean;
  canTell?: (id: string) => boolean;
  failEverywhereWrite?: boolean;
  lanes?: Record<string, string>;
} = {}) {
  const old = options.restartOf;
  const projectId = old?.projectId ?? `picks-${++projects}`;
  const chatPicks = new Map<string, DevicePick>(old?.chatPicks);
  const chatHolds = new Map<string, DevicePickHold>(old?.chatHolds);
  const account = new Map<DevicePickKind, DevicePick>(old?.account);
  const lane: Record<string, string> = { main: "L1", helper: "L1", next: "L1", far: "L2", ...options.lanes };
  const turns = new Map<string, string>([["main", "t1"], ["helper", "t1"], ["next", "t1"], ["far", "t1"]]);
  const automations = new Set<string>();
  const cards: Card[] = [];
  const told: string[] = [];
  const notes: string[] = [];
  const lines = new Map<string, AdeCardPayload>();
  const state = { rate: 5 as number | null, reads: 0, studioOn: true };
  const price = () => ({ kind: "credits" as const, label: state.rate === null ? "Uses credits" : `${state.rate} credits/min`, ratePerMin: state.rate, requiresSpendConsent: true });
  const places = async (): Promise<WherePlace[]> => {
    state.reads += 1;
    const base = { subtitle: "", recommended: false, requiresSpendConsent: false, costKind: "free" as const, costBadge: "Free" };
    return [
      { place: `machine:${STUDIO}`, priceKey: null, option: { ...base, id: `machine:${STUDIO}`, label: "Mac Studio", machineKey: STUDIO, ...(state.studioOn ? {} : { unavailable: "Offline", setup: ["Turn it on."] }) } },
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
      isAutomationRun: async (id) => automations.has(id),
      postLine: async (id, card) => { lines.set(`${id}:${card.cardId}`, card); },
      lastLine: () => null,
      holdOf: (id, kind) => chatHolds.get(`${id}:${kind}`) ?? null,
      saveHold: (id, kind, hold) => { if (hold) chatHolds.set(`${id}:${kind}`, hold); else chatHolds.delete(`${id}:${kind}`); },
    },
    warn: () => {},
  };
  const service = createDevicePickService({ ...deps, saveSimulatorModel: options.saveSimulatorModel ?? null });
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

    // Every start after that, in the lane's other chats and after DAEX restarts, runs on the same yes.
    const two = setUp({ restartOf: one });
    for (const chat of ["main", "helper", "next", "main"]) await expect(two.use(chat, "cloud-iphone")).resolves.toBe("runs");
    two.state.rate = 4;
    await expect(two.use("main", "cloud-iphone")).resolves.toBe("runs");
    expect(two.cards).toHaveLength(0);
    // Another lane never agreed to it.
    void two.use("far", "cloud-iphone");
    expect((await two.card("far")).chat).toBe("far");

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

  it("holds every agent to the pick, helpers too, and asks before another of the person's computers is used", async () => {
    const at = setUp();
    // This computer is where the chat already runs: no card.
    await expect(at.use("main", "here")).resolves.toBe("runs");
    // A helper's ask shows in the chat the person talks to, says who asks, and a second ask joins it.
    const asks = [at.use("helper", `machine:${STUDIO}`), at.use("main", "cloud-iphone")];
    const card = await at.card();
    expect(readApplePlanCard(card.request)?.where).toMatchObject({ helper: true, askerChatId: "helper", scopes: ["chat", "lane", "project", "everywhere"], defaultScope: "lane" });
    await card.answer(pick(`machine:${STUDIO}`, "chat"));
    await expect(Promise.all(asks)).resolves.toEqual(["runs", "device_pick_elsewhere"]);
    expect(at.cards).toHaveLength(1);
    for (const chat of ["main", "helper"]) {
      await expect(at.use(chat, "here")).resolves.toBe("device_pick_elsewhere");
      await expect(at.use(chat, "cloud-iphone", { approved: true })).resolves.toBe("device_pick_elsewhere");
    }
    // Kept for this chat only: the lane's next chat isn't bound by it.
    await expect(at.use("next", "here")).resolves.toBe("runs");
  });

  it("a closed card is not a No, and a No holds until the person writes", async () => {
    const at = setUp();
    const closed = at.use("main", "cloud-iphone");
    (await at.card()).close();
    await expect(closed).resolves.toBe("device_pick_closed");
    await expect(at.use("main", "cloud-iphone")).resolves.toBe("device_pick_closed");
    await expect(at.use("main", "here")).resolves.toBe("device_pick_closed");
    at.service.host.onPersonMessage("main", "hey what happened?");
    const declined = at.use("main", "cloud-iphone");
    await (await at.card()).answer(null);
    await expect(declined).resolves.toBe("device_pick_no");
    await expect(at.use("helper", "cloud-iphone")).resolves.toBe("device_pick_no");
    await expect(at.use("main", "here")).resolves.toBe("device_pick_no");
    expect(at.cards).toHaveLength(2);
    // Their next message can name the place itself, and that is the answer.
    at.service.host.onPersonMessage("main", "ok use the mac studio");
    await expect(at.use("main", `machine:${STUDIO}`)).resolves.toBe("runs");
    expect(at.cards).toHaveLength(2);
    // Asking to change and getting a No holds even the old saved place until the person writes again.
    const changeAsk = at.service.host.askNow({ sessionId: "main", kind: "ios", change: true, why: "Xcode too old" });
    await (await at.card()).answer(null);
    await expect(changeAsk).resolves.toMatchObject({ state: "no" });
    await expect(at.use("main", `machine:${STUDIO}`)).resolves.toBe("device_pick_no");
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

  it("a typed answer counts, credits too, and unclear words never do", async () => {
    const at = setUp();
    const run = at.use("main", "cloud-iphone");
    await at.card();
    for (const text of [
      "what does the cloud iphone cost?", "don't use the cloud iphone", "the readme needs a new title",
      // About the work, not about where it runs.
      "Also check the iPhone layout on the settings page", "Skip iPhone for now", "Save the backup to the cloud",
      "the cloud iphone looks wrong", "i never said no", "Yes, go ahead and refactor auth",
      // Conditional or withheld approval never approves spend.
      "Use the cloud iPhone, but only if it costs no credits", "Use the cloud iPhone for tests, but wait for my approval.",
      // Small talk is no yes to a price.
      "ok", "sure",
    ]) at.service.host.onPersonMessage("main", text);
    // A yes to the agent's own question (even one mentioning iPhone) is not a yes to the card.
    at.service.host.onPersonMessage("main", "yes", "Should I also delete the old tests?");
    at.service.host.onPersonMessage("main", "yes", "Should I also fix the iPhone layout?");
    expect(at.open("main")).toHaveLength(1);
    at.service.host.onPersonMessage("main", "use the cloud iphone for this project");
    await expect(run).resolves.toBe("runs");
    expect(at.service.resolve({ kind: "ios", chatSessionId: "far", laneId: "L2" })).toMatchObject({ place: "cloud-iphone", scope: "project" });
  });

  it("a picked computer that is off or gone asks for another place once, and only for the pick itself", async () => {
    const at = setUp();
    void at.use("main", `machine:${STUDIO}`);
    await (await at.card()).answer(pick(`machine:${STUDIO}`, "lane"));
    at.state.studioOn = false;
    const failed = { kind: "ios" as const, chatSessionId: "main", laneId: "L1" };
    await expect(at.service.askInstead({ ...failed, target: "machine:0ther0000000000" })).resolves.toBeNull();
    const again = at.service.askInstead({ ...failed, target: "machine:mac studio", named: "mac studio" });
    const card = await at.card();
    expect(readApplePlanCard(card.request)?.where?.notice).toMatch(/Mac Studio isn.t available/);
    await card.answer(pick("cloud-iphone", "lane", true));
    await expect(again).resolves.toMatchObject({ code: "device_pick_elsewhere" });
    await expect(at.use("main", "cloud-iphone")).resolves.toBe("runs");
    expect(at.cards).toHaveLength(2);
  });

  it("an automation never stops to ask, and a saved always-allow counts as the yes", async () => {
    const at = setUp();
    at.automations.add("far");
    await expect(at.use("far", "cloud-iphone")).resolves.toBe("runs");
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
    await expect(at.use("main", `machine:${STUDIO}`)).resolves.toBe("runs");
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
    const PRO = { identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro", name: "iPhone 18 Pro", family: "iphone" as const };
    const prefs = createApplePlanPrefsStore({ db });
    const resolver = createApplePlanResolver({
      projectId: at.projectId, projectRoot: app, resolveLaneRoot: async () => app, prefs, where: at.service,
      probeHost: async () => ({ platform: "darwin", readiness: "ready", machineName: "Studio", xcodeVersion: "27.0" }),
      probeFleet: async () => [],
      checkExpoGo: async () => { throw new Error("offline"); },
      readSimulatorModels: async () => ({ runtimes: [{ identifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-0", name: "iOS 27.0", version: "27.0", platform: "iOS", deviceTypes: [PRO] }], lastDeviceType: null }),
    });
    const model = () => prefs.getPreferences({ projectId: at.projectId }).projectDefaults.sim_model?.value;
    for (const [chat, answer, saved] of [["main", "com.apple.CoreSimulator.SimDeviceType.iPhone-Gone", undefined], ["next", PRO.identifier, PRO.identifier]] as const) {
      const plan = resolver.plan({ intent: "preview", ask: true, laneId: "L1", chatSessionId: chat });
      const card = await at.card(chat);
      expect(readApplePlanCard(card.request)?.simulatorModel?.choices.map((choice) => choice.id)).toEqual([PRO.identifier]);
      await card.answer({ ...pick("local-mac", "chat"), [APPLE_PLAN_SIM_MODEL_QUESTION_ID]: [answer] });
      await expect(plan).resolves.toMatchObject({ mode: "auto", chosen: { optionId: "local-mac", source: "user-card" } });
      expect(model()).toBe(saved);
    }
    // Picked: the next preview runs with no card.
    await expect(resolver.plan({ intent: "preview", ask: true, laneId: "L1", chatSessionId: "next" })).resolves.toMatchObject({ mode: "auto" });
    expect(at.cards).toHaveLength(2);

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
    // 1. A No hold survives a restart and blocks even when a wider lane pick exists, until the person writes again.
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
    // Re-test clearing via a person message after restart.
    const afterRestart2 = setUp({ restartOf: beforeRestart });
    afterRestart2.service.host.onPersonMessage("main", "ok try again");
    const afterWriteRestart = setUp({ restartOf: afterRestart2 });
    await expect(afterWriteRestart.use("main", `machine:${STUDIO}`)).resolves.toBe("runs");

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

  it("offers only the opposite OS at full price on cloud computers and keeps personal online Macs recommended first", () => {
    const cloudStatus = {
      hours: { left: 10, extraHours: { enabled: false } },
      computers: { inUse: 1, awake: 1, limit: 3 },
      mac: {
        label: "Mac",
        shape: "6 CPU · 8 GB · 20 GB drive",
        ratePerMinute: 0.5,
        creditsPerMinute: 4,
        rate: "4 credits a minute with ads · 5 with no ads",
        timeLeft: "2 h",
        startsIn: "in a minute or two",
        summary: "A macOS computer.",
        keeps: "Only its drive is kept.",
      },
      sizes: [
        { id: "large", label: "Large", kind: "full", cpu: 4, memoryGb: 16, hoursRate: 2.5, usesHours: true, isDefault: false },
      ],
      pricing: {
        creditScale: 10,
        ads: { available: true, on: true, discountPct: 20, sentence: "Ads are on", setting: "Settings" },
        sizes: [{ id: "large", price: "20 credits an hour with ads · 25 with no ads" }],
        computers: [],
        iphone: null,
      },
    } as unknown as CloudAccountStatus;
    const onlineMac = { machineKey: STUDIO, name: "Mac Studio", platform: "darwin", online: true, isSelf: false, isCloud: false };
    const hereLinux = { able: false, setUp: false, name: "Cloud Linux", machineKey: SELF };

    // Cloud Linux: Mac work offers DAEX Cloud Mac at full price (5 credits a minute), after personal online Mac; Android hides Cloud Linux.
    const linuxMacPlaces = listDevicePlaces({
      kind: "mac", here: hereLinux, computers: [onlineMac], cloud: cloudStatus,
      ownCloud: { linux: null, mac: null }, hostCloudOs: "linux",
    });
    expect(linuxMacPlaces.map((p) => p.place)).toEqual([`machine:${STUDIO}`, "cloud-mac"]);
    expect(linuxMacPlaces[0]!.option.recommended).toBe(true);
    const cloudMacPlace = linuxMacPlaces[1]!;
    expect(cloudMacPlace.option.recommended).toBe(false);
    expect(cloudMacPlace.option.costBadge).toBe("5 credits a minute");
    expect(cloudMacPlace.priceKey).toBe("credits|5|5 credits a minute");
    expect(cloudMacPlace.option.needs?.some((line) => /second computer.*full price/i.test(line))).toBe(true);

    const linuxAndroidPlaces = listDevicePlaces({
      kind: "android", here: hereLinux, computers: [], cloud: cloudStatus,
      ownCloud: { linux: null, mac: null }, hostCloudOs: "linux",
    });
    expect(linuxAndroidPlaces.some((p) => p.place === "cloud-linux")).toBe(false);

    // Cloud Mac: Android offers Cloud Linux at full price (25 credits an hour); Mac work hides Cloud Mac.
    const macAndroidPlaces = listDevicePlaces({
      kind: "android", here: hereLinux, computers: [], cloud: cloudStatus,
      ownCloud: { linux: null, mac: null }, hostCloudOs: "mac",
    });
    const cloudLinuxPlace = macAndroidPlaces.find((p) => p.place === "cloud-linux");
    expect(cloudLinuxPlace?.option.costBadge).toBe("25 credits an hour");
    expect(cloudLinuxPlace?.option.costBadge).not.toMatch(/with ads|20 credits/i);
    expect(cloudLinuxPlace?.option.needs?.some((line) => /second computer.*full price/i.test(line))).toBe(true);

    const macMacPlaces = listDevicePlaces({
      kind: "mac", here: { able: true, setUp: true, name: "Cloud Mac", machineKey: SELF }, computers: [], cloud: cloudStatus,
      ownCloud: { linux: null, mac: null }, hostCloudOs: "mac",
    });
    expect(macMacPlaces.some((p) => p.place === "cloud-mac")).toBe(false);
    expect(borrowedMacFact(cloudStatus, null, "mac")).toBeNull();

    // Person's own machine: keeps ad-inclusive label unchanged.
    expect(borrowedMacFact(cloudStatus, null, null)?.rateLabel).toBe("4 credits a minute with ads · 5 with no ads");
  });
});
