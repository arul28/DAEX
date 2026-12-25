import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { botSettingKey } from "../../../../desktop/src/shared/botRegistry";
import type { BotHome, BotId, BotStatus } from "../../../../desktop/src/shared/types/bots";
import { loadNodeSqlite } from "../../../../desktop/src/main/services/projects/readOnlySqlite";
import { createBotRegistryStore, type BotRegistrySettings } from "./botRegistryStore";
import { leaveScoutsToTakeCommand } from "../../../../account-directory/src/cloud/computerCommands";
import { clearCloudScoutsArriving, cloudScoutsArriving, cloudScoutsToTakeFile } from "../power/cloudMoveMark";
import { ownCloudScoutId } from "./cloudBootBot";
import { createCloudScoutHandoff, readCloudScoutHandoffAsk, type CloudScoutHandoffAsk, type CloudScoutHandoffDeps } from "./cloudScoutHandoff";

/**
 * The step of a DAEX Cloud move after which the server deletes the old
 * computer. Real: the account's scouts (over rows kept in memory), the files
 * and the database that arrived. Faked: the scouts' runtime and the server.
 */

const OWN = "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa" as BotId;
const GUEST = "bot_bbbbbbbbbbbbbbbbbbbbbbbbbb" as BotId;
const ELSEWHERE = "bot_cccccccccccccccccccccccccc" as BotId;
const at = "2026-12-20T08:00:00.000Z";
const NOW = "2026-12-25T10:00:00.000Z";
const OLD = { instanceId: "inst-old", machineKey: "mk-old", deviceId: "dev-old" };
const ASK: CloudScoutHandoffAsk = { from: OLD, sizeId: "xlarge", ownScoutId: OWN, sourceGone: false };
const cloudHome = (instanceId: string | null, deviceId: string | null, machineKey: string | null): BotHome => ({ kind: "cloud", instanceId, deviceId, machineKey, name: "Ops box", sizeId: "medium", chosenAt: at });
const onOld = cloudHome(OLD.instanceId, "dev-old", OLD.machineKey);
/** What `daex scouts create --home this` writes on a DAEX Cloud computer. */
const byDevice = (deviceId: string): BotHome => ({ kind: "machine", deviceId, name: "Ops box", chosenAt: at });
const onMac: BotHome = { kind: "machine", deviceId: "dev-mac", name: "My Mac", chosenAt: at };
const logger = { info: () => {}, warn: () => {} };

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function computer(homes: Partial<Record<BotId, BotHome>> = { [OWN]: onOld }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "daex-scout-handoff-"));
  roots.push(root);
  const stateDir = path.join(root, "bots");
  const botsStateRoot = path.join(stateDir, "state");
  const dbPath = path.join(botsStateRoot, ".ade", "ade.db");
  const memoryDir = (botId: BotId) => path.join(botsStateRoot, "cto", botId, "cto");
  /** What happened, in order. */
  const log: string[] = [];

  const rows = new Map<string, { scope: string; key: string; value: unknown; updatedAt: string }>();
  let revision = 0;
  const account = { online: true, confirms: true, takesWrites: true };
  /** Whether the account still has the old computer; an error: it can't be asked. */
  const old: { there: boolean | Error } = { there: false };
  /** Runs before each read of the account's settings answers. */
  const onSync = { run: () => {} };
  const put = (key: string, value: unknown) => {
    revision += 1;
    rows.set(key, { scope: "all", key, value, updatedAt: new Date(Date.parse(at) + revision * 1_000).toISOString() });
  };
  const settings = {
    list: () => [...rows.values()],
    get: (_scope: string, key: string) => rows.get(key)?.value,
    set: (_scope: string, key: string, value: unknown) => {
      if (!account.takesWrites) return false;
      const [, part, id] = key.split(".");
      log.push(`${part}:${id}`);
      put(key, value);
      if (!account.confirms) account.online = false;
      return true;
    },
    revision: () => revision,
    sync: async () => { onSync.run(); return account.online ? "ready" : "offline"; },
  };
  const registry = createBotRegistryStore({ settings: () => settings as unknown as BotRegistrySettings });
  const setHome = (botId: BotId, home: BotHome) => put(botSettingKey("home", botId), home);

  const chats = new Map<string, { lastOutputPreview: string | null; events: number }>();
  for (const [botId, home] of Object.entries(homes) as [BotId, BotHome][]) {
    put(botSettingKey("bot", botId), { v: 1, id: botId, kind: "bot", name: `Scout ${botId.slice(4, 5)}`, look: { animal: "fox", color: "amber", skin: "natural" }, createdAt: at, createdBy: { kind: "person" } });
    setHome(botId, home);
    put(botSettingKey("status", botId), { v: 1, sessionId: `chat-${botId}`, homeDeviceId: home!.deviceId ?? "", lastReplySeq: 3, lastReplyAt: at, needsYou: false, working: true, activity: "Reading", updatedAt: at });
    chats.set(`chat-${botId}`, { lastOutputPreview: "Done.", events: 3 });
    fs.mkdirSync(memoryDir(botId), { recursive: true });
    fs.writeFileSync(path.join(memoryDir(botId), "MEMORY.md"), "what it knows");
  }
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new (loadNodeSqlite().DatabaseSync)(dbPath);
  db.exec("create table notes (text text); insert into notes values ('kept')");
  db.close();

  const noteFilesMoved = vi.fn(async (_move: { fromDeviceId: string | null; fromChosenAt: string | null; toChosenAt: string; mayBeCut: boolean }) => { log.push("files_noted"); return true; });
  const setRunOn = vi.fn();
  const projects = { rules: [{ id: "rule-old", home: { deviceId: "dev-old" } }, { id: "rule-mac", home: { deviceId: "dev-mac" } }] };
  const openProjects = vi.fn(async (): ReturnType<CloudScoutHandoffDeps["openProjects"]> => [{
    projectId: "project-app",
    runtime: { projectConfigService: { get: () => ({ local: { automations: projects.rules } }) }, automationService: { setRunOn } } as never,
  }]);
  const deps = {
    openMovedScout: vi.fn(async (botId: BotId) => ({
      host: "bots" as const,
      runtime: { sessionService: { get: (id: string) => chats.get(id) ?? null } } as never,
      chat: { getChatEventHistory: async (id: string) => ({ sessionFound: true, events: Array.from({ length: chats.get(id)!.events }) }) } as never,
      memoryDir: memoryDir(botId),
      accountCopy: { noteFilesMoved },
      close: async () => {},
    })),
    hostMovedScout: vi.fn(async (_botId: BotId, _fromHome: unknown) => { log.push("hosted"); }),
    expectMoveIn: vi.fn((..._args: unknown[]) => { log.push("copy_expected"); }),
    registerWakes: vi.fn(async (_options: { textsHookId?: string | null }): Promise<{ events: "confirmed" | "failed"; prs: "confirmed" }> => { log.push("wakes"); return { events: "confirmed", prs: "confirmed" }; }),
    clearArriving: vi.fn(() => { log.push("arrived"); clearCloudScoutsArriving(root); }),
    takeOwnScout: vi.fn(),
  };
  /** As the server leaves it before it asks (`adoptScoutsCommand`). */
  const arrive = () => { fs.mkdirSync(path.join(root, "cloud"), { recursive: true }); fs.writeFileSync(path.join(root, "cloud", "scouts-arriving"), ""); };
  arrive();
  const handoff = () => createCloudScoutHandoff({
    registry,
    router: { openMovedScout: deps.openMovedScout, hostMovedScout: deps.hostMovedScout, refreshTexting: () => {} },
    botsScope: { bootedRuntime: async () => null, expectMoveIn: deps.expectMoveIn as never },
    cloudInstanceId: "inst-new",
    localDeviceId: () => "dev-new",
    localMachineKey: () => "mk-new",
    botsStateRoot,
    stateDir,
    openProjects,
    registerWakes: deps.registerWakes,
    textsHookId: async (botId) => `hook-${botId}`,
    takeOwnScout: deps.takeOwnScout,
    arriving: () => cloudScoutsArriving(root),
    clearArriving: deps.clearArriving,
    leftAskFile: cloudScoutsToTakeFile(root),
    computerThere: async (instanceId) => {
      if (old.there instanceof Error) throw old.there;
      return old.there && instanceId === OLD.instanceId;
    },
    holdAwake: async (work) => await work(),
    logger,
    now: () => new Date(NOW),
  });
  return {
    ...deps, account, old, arrive, chats, dbPath, handoff, log, memoryDir, noteFilesMoved, onSync, openProjects, put, root, setHome, setRunOn, stateDir,
    home: (botId: BotId) => rows.get(botSettingKey("home", botId))!.value as BotHome,
    status: (botId: BotId) => rows.get(botSettingKey("status", botId))!.value as BotStatus,
  };
}

/** Lets file reads and promises go on until it holds, with the clock standing still. */
const until = async (holds: () => boolean): Promise<void> => {
  // By time, not by turns: on a busy computer one file read can take thousands of turns.
  const end = performance.now() + 10_000;
  while (!holds() && performance.now() < end) await new Promise((resolve) => setImmediate(resolve));
  expect(holds()).toBe(true);
};

const HERE = { kind: "cloud", instanceId: "inst-new", deviceId: "dev-new", machineKey: "mk-new", sizeId: "xlarge", chosenAt: NOW };

describe("a DAEX Cloud computer taking over the Scouts of the one that moved to it", () => {
  it("takes every Scout of the old computer and no other, each with its files noted and its wakes registered before its home changes", async () => {
    // The guest's home was written before the old computer had its server id.
    const c = computer({ [OWN]: onOld, [GUEST]: cloudHome(null, "dev-old", OLD.machineKey), [ELSEWHERE]: onMac });
    c.put("bots.texting", { v: 1, botId: GUEST, at });

    expect(await c.handoff().adopt(ASK)).toEqual({ ok: true, scouts: [OWN, GUEST], warnings: [] });

    expect([c.home(OWN), c.home(GUEST), c.home(ELSEWHERE)]).toEqual([expect.objectContaining(HERE), expect.objectContaining(HERE), onMac]);
    // The same chat goes on, on this computer, with no turn left running.
    expect(c.status(OWN)).toMatchObject({ sessionId: `chat-${OWN}`, homeDeviceId: "dev-new", working: false, lastReplyAt: at });
    expect(c.noteFilesMoved).toHaveBeenCalledWith({ fromDeviceId: "dev-old", fromChosenAt: at, toChosenAt: NOW, mayBeCut: false });
    expect(c.log).toEqual(["files_noted", "files_noted", "wakes", `home:${OWN}`, `status:${OWN}`, `home:${GUEST}`, `status:${GUEST}`, "hosted", "hosted", "arrived", "wakes"]);
    // Asleep, the new computer is woken by the person's texts to that Scout too.
    expect(c.registerWakes.mock.calls).toEqual([[{ textsHookId: `hook-${GUEST}` }], [{ textsHookId: `hook-${GUEST}` }]]);
    // An automation that ran on the old computer runs here, and one of another computer stays there.
    expect(c.setRunOn.mock.calls).toEqual([[{ id: "rule-old" }]]);
    // After a restart this computer still is that Scout's own.
    expect(ownCloudScoutId({ stateDir: c.stateDir, cloudInstanceId: "inst-new", logger, env: {} })).toBe(OWN);
  });

  it.each<[string, (c: ReturnType<typeof computer>) => void]>([
    ["its database is damaged", (c) => { const size = fs.statSync(c.dbPath).size; fs.writeFileSync(c.dbPath, Buffer.concat([fs.readFileSync(c.dbPath).subarray(0, 100), Buffer.alloc(size - 100, 7)])); }],
    ["its memory isn't there", (c) => fs.rmSync(c.memoryDir(OWN), { recursive: true })],
    ["its chat isn't there", (c) => { c.chats.clear(); }],
    ["its chat is there with nothing in it", (c) => { c.chats.get(`chat-${OWN}`)!.events = 0; }],
    ["its memory isn't there and its home names the old computer by its account key", (c) => { c.setHome(OWN, byDevice(OLD.machineKey)); fs.rmSync(c.memoryDir(OWN), { recursive: true }); }],
  ])("leaves the Scout on the old computer when %s, and never tries that again", async (_label, damage) => {
    const c = computer();
    damage(c);
    const before = c.home(OWN);

    expect(await c.handoff().adopt(ASK)).toEqual({ ok: false, retry: false, error: expect.stringMatching(/didn't arrive whole/) });

    expect(c.home(OWN)).toEqual(before);
    expect([c.noteFilesMoved, c.registerWakes, c.hostMovedScout, c.takeOwnScout].map((call) => call.mock.calls.length)).toEqual([0, 0, 0, 0]);
  });

  it.each<[string, (c: ReturnType<typeof computer>) => void]>([
    ["the account can't be read", (c) => { c.account.online = false; }],
    ["the wakes couldn't be registered", (c) => { c.registerWakes.mockResolvedValueOnce({ events: "failed", prs: "confirmed" }); }],
    ["the account doesn't take the home", (c) => { c.account.takesWrites = false; }],
  ])("leaves the Scout on the old computer when %s, and asks to be run again", async (_label, breaks) => {
    const c = computer();
    breaks(c);

    expect(await c.handoff().adopt(ASK)).toMatchObject({ ok: false, retry: true });

    expect([c.home(OWN), c.hostMovedScout.mock.calls.length]).toEqual([onOld, 0]);
  });

  it("isn't done until the account confirms the home, and a second run finishes what the first began", async () => {
    const c = computer();
    c.account.confirms = false;
    expect(await c.handoff().adopt(ASK)).toMatchObject({ ok: false, retry: true });
    expect(c.setRunOn).not.toHaveBeenCalled();
    // The move may still be undone: this computer isn't that Scout's own yet.
    const own = () => ownCloudScoutId({ stateDir: c.stateDir, cloudInstanceId: "inst-new", logger, env: {} });
    expect(own()).toBeNull();

    Object.assign(c.account, { online: true, confirms: true });
    c.arrive();
    c.log.length = 0;
    // The brain restarted in between: only what is on the disk and on the account is left of the first run.
    expect(await c.handoff().adopt(ASK)).toEqual({ ok: true, scouts: [OWN], warnings: [] });

    // Hosted by this run: the first one ended before that.
    expect(c.log).toEqual(["wakes", "hosted", "arrived", "wakes"]);
    expect(c.hostMovedScout.mock.calls).toEqual([[OWN, null]]);
    expect(c.home(OWN)).toMatchObject(HERE);
    expect(own()).toBe(OWN);
    // Nothing on the account names the old computer any more, yet its automations are found.
    expect(c.setRunOn.mock.calls).toEqual([[{ id: "rule-old" }]]);
  });

  it.each([
    ["device", OLD.deviceId, null, { sizeId: undefined, shapeId: undefined }],
    // A size with no tier goes in both fields, as every other home holds it.
    ["account key", OLD.machineKey.toUpperCase(), "c-4x16", { sizeId: "medium", shapeId: "c-4x16" }],
  ])("takes along a Scout made on the old computer, whose home names only that computer's %s", async (_label, deviceId, size, sizes) => {
    const c = computer({ [OWN]: onOld, [GUEST]: byDevice(deviceId), [ELSEWHERE]: onMac });
    c.put(botSettingKey("status", GUEST), { ...c.status(GUEST), homeDeviceId: OLD.deviceId });

    const { sizeId } = readCloudScoutHandoffAsk({ from: OLD.instanceId, size })!;
    expect(await c.handoff().adopt({ ...ASK, sizeId })).toEqual({ ok: true, scouts: [OWN, GUEST], warnings: [] });

    // This computer's size, or none when the server named none: the old one's isn't kept.
    const { sizeId: _size, ...here } = HERE;
    for (const botId of [OWN, GUEST]) {
      const home = c.home(botId) as Partial<typeof HERE & { shapeId: string }>;
      expect(home).toMatchObject(here);
      expect([home.sizeId, home.shapeId]).toEqual([sizes.sizeId, sizes.shapeId]);
    }
    expect(c.home(ELSEWHERE)).toEqual(onMac);
    expect(c.noteFilesMoved.mock.calls.map(([move]) => move.fromDeviceId)).toEqual([OLD.deviceId, OLD.deviceId]);
  });

  it("takes nothing over on a computer no move brought Scouts to", async () => {
    const c = computer();
    clearCloudScoutsArriving(c.root);

    expect(await c.handoff().adopt(ASK)).toMatchObject({ ok: false, retry: false });

    expect([c.home(OWN), c.log]).toEqual([onOld, []]);
  });

  it("writes no home over the person's newer choice when a read of the account that began before it is still going", async () => {
    const c = computer();
    c.openProjects.mockImplementationOnce(async () => {
      let reads = 0;
      // The first read answers with the account as it was before.
      c.onSync.run = () => { reads += 1; if (reads === 2) c.setHome(OWN, onMac); };
      return [];
    });

    expect(await c.handoff().adopt(ASK)).toEqual({ ok: true, scouts: [], warnings: [] });

    expect(c.home(OWN)).toEqual(onMac);
    expect(c.log).not.toContain(`home:${OWN}`);
  });

  it("a Scout that came to the old computer while the others were looked at isn't left behind", async () => {
    const c = computer({ [OWN]: onOld, [GUEST]: onMac });
    c.openProjects.mockImplementationOnce(async () => { c.setHome(GUEST, onOld); return []; });

    expect(await c.handoff().adopt(ASK)).toMatchObject({ ok: false, retry: true });
    expect([c.home(OWN), c.home(GUEST)]).toEqual([onOld, onOld]);

    expect(await c.handoff().adopt(ASK)).toEqual({ ok: true, scouts: [OWN, GUEST], warnings: [] });
  });

  it("a Scout whose account copy has more than what arrived goes on from that copy", async () => {
    const c = computer();
    c.noteFilesMoved.mockResolvedValueOnce(false);

    expect(await c.handoff().adopt(ASK)).toEqual({ ok: true, scouts: [OWN], warnings: [`from_copy:${OWN}`] });

    expect(c.hostMovedScout.mock.calls).toEqual([[OWN, expect.objectContaining({ cloudInstanceId: OLD.instanceId, deviceId: OLD.deviceId })]]);
  });

  it("follows the person: a Scout they moved to their Mac or deleted during the move is left as they put it", async () => {
    const c = computer({ [OWN]: onOld, [GUEST]: onOld, [ELSEWHERE]: onOld });
    c.openProjects.mockImplementationOnce(async () => {
      c.setHome(OWN, onMac);
      c.put(botSettingKey("deleted", GUEST), { v: 1, deletedAt: NOW });
      return [];
    });

    expect(await c.handoff().adopt(ASK)).toEqual({ ok: true, scouts: [ELSEWHERE], warnings: [] });

    expect([c.home(OWN), c.home(GUEST)]).toEqual([onMac, onOld]);
    expect(c.hostMovedScout.mock.calls.map(([botId]) => botId)).toEqual([ELSEWHERE]);
  });

  it("a Scout that was still on its way to the old computer goes on from its account copy, and from its files when they are whole", async () => {
    const c = computer({ [OWN]: onOld, [GUEST]: onOld });
    const { sessionId } = c.status(OWN);
    for (const botId of [OWN, GUEST]) c.put(botSettingKey("status", botId), { ...c.status(botId), homeDeviceId: "dev-mac" });
    c.chats.delete(sessionId!);

    expect(await c.handoff().adopt(ASK)).toEqual({ ok: true, scouts: [OWN, GUEST], warnings: [`from_copy:${OWN}`] });

    // Its conversation is still on the Mac: the old computer never had it.
    expect(c.hostMovedScout.mock.calls).toEqual([[OWN, { cloudInstanceId: null, deviceId: "dev-mac", machineKey: null, sessionId }], [GUEST, null]]);
  });

  it("with the old computer gone, takes a Scout whose files are broken from its account copy, and keeps the broken database aside", async () => {
    const c = computer();
    fs.writeFileSync(c.dbPath, "half of a database");
    c.chats.clear();
    c.registerWakes.mockRejectedValueOnce(new Error("offline"));

    expect(await c.handoff().adopt({ ...ASK, sourceGone: true })).toEqual({ ok: true, scouts: [OWN], warnings: [`from_copy:${OWN}`] });

    expect(c.home(OWN)).toMatchObject(HERE);
    const from = { cloudInstanceId: OLD.instanceId, deviceId: "dev-old", machineKey: OLD.machineKey, sessionId: `chat-${OWN}` };
    expect(c.hostMovedScout.mock.calls).toEqual([[OWN, from]]);
    // The home's write starts hosting by itself: by then it must know that the copy is still to come.
    expect(c.log.slice(0, 2)).toEqual(["copy_expected", `home:${OWN}`]);
    expect(c.noteFilesMoved).not.toHaveBeenCalled();
    expect(fs.existsSync(c.dbPath)).toBe(false);
    expect(fs.readFileSync(`${c.dbPath}.broken-${Date.parse(NOW)}`, "utf8")).toBe("half of a database");
  });

  describe.runIf(process.platform !== "win32")("with the old computer gone and the server no longer asking", () => {
    afterEach(() => { vi.useRealTimers(); });
    const leaveAsk = (c: ReturnType<typeof computer>) => execFileSync("/bin/sh", ["-c", leaveScoutsToTakeCommand({
      jobId: "move-1", fromInstanceId: OLD.instanceId, fromMachineKey: OLD.machineKey, fromDeviceId: OLD.deviceId, ownScoutId: OWN, sizeId: "xlarge",
    })], { env: { ...process.env, ADE_HOME: c.root } });

    it("tries again after 1, 5 and then every 15 minutes, so an account that can't be reached doesn't keep the computer awake", async () => {
      const c = computer();
      leaveAsk(c);
      c.account.online = false;
      let reads = 0;
      c.onSync.run = () => { reads += 1; };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      c.handoff().finishLeft();
      for (const minutes of [1, 5, 15, 15]) {
        await until(() => vi.getTimerCount() === 1);
        const before = reads;
        vi.advanceTimersByTime(minutes * 60_000 - 1);
        expect([vi.getTimerCount(), reads]).toEqual([1, before]);
        vi.advanceTimersByTime(1);
        await until(() => reads > before);
      }
      await until(() => vi.getTimerCount() === 1);
    });

    it("takes nothing from an old computer that is there after all, or while nobody can say, and stops asking after a day", async () => {
      const c = computer();
      leaveAsk(c);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const waits = async () => { await until(() => vi.getTimerCount() === 1); expect([c.home(OWN), c.log]).toEqual([onOld, []]); };
      c.old.there = new Error("offline");
      c.handoff().finishLeft();
      await waits();
      c.old.there = true;
      vi.advanceTimersByTime(60_000);
      await waits();

      const yesterday = new Date(Date.parse(NOW) - 25 * 60 * 60_000);
      fs.utimesSync(cloudScoutsToTakeFile(c.root), yesterday, yesterday);
      vi.advanceTimersByTime(5 * 60_000);
      await until(() => !cloudScoutsArriving(c.root));
      expect([c.home(OWN), vi.getTimerCount()]).toEqual([onOld, 0]);
    });

    it.each([["once the account answers", false], ["after a restart", true]])("finishes by itself %s", async (_label, restarts) => {
      // Only the ask names the old computer's device.
      const c = computer({ [OWN]: byDevice(OLD.deviceId) });
      leaveAsk(c);
      c.account.online = false;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      c.handoff().finishLeft();
      await until(() => vi.getTimerCount() === 1);
      expect([c.home(OWN), cloudScoutsArriving(c.root)]).toEqual([byDevice(OLD.deviceId), true]);

      c.account.online = true;
      if (restarts) {
        vi.clearAllTimers();
        c.handoff().finishLeft();
      } else {
        vi.advanceTimersByTime(60_000);
      }
      await until(() => c.registerWakes.mock.calls.length === 2);

      expect(c.home(OWN)).toMatchObject(HERE);
      // Whole here, so its own files are used: read as files whose copying may have stopped partway.
      expect(c.hostMovedScout.mock.calls).toEqual([[OWN, null]]);
      expect(c.noteFilesMoved.mock.calls.at(-1)![0].mayBeCut).toBe(true);
      expect([cloudScoutsArriving(c.root), fs.existsSync(cloudScoutsToTakeFile(c.root)), vi.getTimerCount()]).toEqual([false, false, 0]);
    });
  });
});
