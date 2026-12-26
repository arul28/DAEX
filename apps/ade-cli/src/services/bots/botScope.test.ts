import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotsScope, purgeBotVaultCopy, type BotsScopeOptions } from "./botScope";
import { botCopyRef, botSettingKey } from "../../../../desktop/src/shared/botRegistry";
import type { BotId, BotSummary } from "../../../../desktop/src/shared/types/bots";

const DELETED = "bot_dddddddddddddddddddddddddd" as BotId;
const MOVED = "bot_mmmmmmmmmmmmmmmmmmmmmmmmmm" as BotId;
const UNCONFIRMED = "bot_eeeeeeeeeeeeeeeeeeeeeeeeee" as BotId;
const WANTED = "bot_wwwwwwwwwwwwwwwwwwwwwwwwww" as BotId;
const at = "2026-12-03T00:00:00.000Z";

const homes: string[] = [];
const hostPlatform = process.platform;
afterEach(() => {
  Object.defineProperty(process, "platform", { value: hostPlatform });
  vi.unstubAllEnvs();
  for (const dir of homes.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A Linux machine's DAEX home (the file system is the boundary): each scout's memory, working and browser folder. */
function machineHome(ids: BotId[]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-bots-scope-"));
  homes.push(home);
  vi.stubEnv("ADE_HOME", home);
  Object.defineProperty(process, "platform", { value: "linux" });
  const foldersOf = (botId: BotId) => [
    path.join(home, "bots", "state", "memory", botId),
    path.join(home, "bots", "workspaces", botId),
    path.join(home, "linux-desktop", "lanes", botId),
  ];
  for (const botId of ids) {
    for (const folder of foldersOf(botId)) {
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, "notes.md"), "kept until the scout is deleted");
    }
  }
  return { held: (botId: BotId) => foldersOf(botId).filter((folder) => fs.existsSync(folder)).length };
}

const summary = (id: BotId): BotSummary => ({ v: 1, id, kind: "bot", name: id, look: { animal: "fox", color: "teal" }, createdAt: at, createdBy: { kind: "person" } }) as unknown as BotSummary;

function scope(args: {
  listed: BotId[];
  hostsHere: (botId: BotId) => boolean;
  deleted?: BotId[];
  tombstoned?: BotId[];
  createRuntime: () => Promise<unknown>;
  accountStores?: BotsScopeOptions["accountStores"];
  link?: unknown;
  onInfo?: (event: string, meta?: Record<string, unknown>) => void;
}) {
  const registry = {
    list: () => args.listed.map(summary),
    get: (id: BotId) => (args.listed.includes(id) ? summary(id) : null),
    read: () => ({ bots: args.listed.map(summary), deleted: (args.deleted ?? []).map((id) => ({ id, deletedAt: at })), skipped: [], pins: [] }),
    readSetting: (_scope: string, key: string) =>
      (args.tombstoned ?? []).some((id) => key === botSettingKey("deleted", id)) ? { v: 1, deletedAt: at } : undefined,
    onChange: () => () => {},
  };
  return new BotsScope({
    registry: registry as unknown as BotsScopeOptions["registry"],
    link: () => (args.link ?? null) as never,
    accountStores: args.accountStores ?? (() => null),
    hostsHere: args.hostsHere,
    localDeviceId: () => "device-here",
    logger: { info: args.onInfo ?? (() => {}), warn: () => {} },
    createRuntime: args.createRuntime as never,
  });
}

describe("a computer's bots scope", () => {
  // Data-loss and privacy path: a delete removes the scout's chat and folders
  // here for good, and nothing of a scout that only moved away or whose
  // delete the account has not confirmed with its tombstone row.
  it("purges only a scout the account tombstoned, booting once for its chat, and keeps a moved scout's data", async () => {
    const disk = machineHome([DELETED, MOVED, UNCONFIRMED]);
    const deleteBotChats = vi.fn(async () => 1);
    const createRuntime = vi.fn(async () => ({ agentChatService: { deleteBotChats }, dispose: async () => {} }));
    let purged!: () => void;
    const done = new Promise<void>((resolve) => { purged = resolve; });
    const bots = scope({
      listed: [MOVED],
      hostsHere: () => false,
      deleted: [DELETED, UNCONFIRMED],
      tombstoned: [DELETED],
      createRuntime,
      onInfo: (event) => { if (event === "bots.scope_purged") purged(); },
    });

    // No scout lives here, but a deleted one left its folders: the scope boots once to remove its chat.
    bots.start();
    await done;

    expect(createRuntime).toHaveBeenCalledTimes(1);
    expect(deleteBotChats.mock.calls).toEqual([[DELETED]]);
    expect(disk.held(DELETED)).toBe(0);
    expect(disk.held(MOVED)).toBe(3);
    expect(disk.held(UNCONFIRMED)).toBe(3);
    await bots.dispose();
  });

  // Lifecycle race: the brain shuts the scope down while its first boot is
  // still running. The late runtime is closed, and nothing is hosted on it.
  it("closes a runtime that finishes booting after dispose and hosts nothing on it", async () => {
    machineHome([]);
    let finishBoot!: () => void;
    const runtime = { agentChatService: { onBotStatusChange: () => () => {} }, dispose: vi.fn(async () => {}) };
    const createRuntime = vi.fn(() => new Promise((resolve) => { finishBoot = () => resolve(runtime); }));
    const link = { attachChatService: vi.fn(() => () => {}), attachBrain: vi.fn() };
    const bots = scope({ listed: [WANTED], hostsHere: () => true, createRuntime, link });

    const hosting = bots.hostScout(WANTED);
    expect(createRuntime).toHaveBeenCalledTimes(1);
    const disposing = bots.dispose();
    finishBoot();

    await expect(hosting).rejects.toThrow(/stopped/);
    await disposing;
    expect(runtime.dispose).toHaveBeenCalledTimes(1);
    expect(link.attachChatService).not.toHaveBeenCalled();
    expect(link.attachBrain).not.toHaveBeenCalled();
    expect(bots.hostsScoutNow(WANTED)).toBe(false);
    await expect(bots.hostScout(WANTED)).rejects.toThrow(/stopped/);
    expect(createRuntime).toHaveBeenCalledTimes(1);
  });

  // Another computer's Scout until the account says it lives here: looking at what a move brought must not make it one of this computer's.
  it("opens what a move brought of a scout without hosting it, and makes nothing for one that brought nothing", async () => {
    machineHome([]);
    const runtime = { projectRoot: homes[0]!, agentChatService: { onBotStatusChange: () => () => {} }, dispose: async () => {} };
    const link = { attachChatService: vi.fn(() => () => {}), attachBrain: vi.fn() };
    const bots = scope({ listed: [MOVED], hostsHere: () => false, createRuntime: async () => runtime, link });

    const files = await bots.openMoved(MOVED);

    expect(files).toMatchObject({ runtime, accountCopy: null });
    expect(fs.existsSync(files.memoryDir!)).toBe(false);
    await files.close();
    expect(bots.hostsScoutNow(MOVED)).toBe(false);
    await bots.dispose();
  });

  it("purges a deleted scout's cto_copy and archive chunks from the vault without touching other scouts", async () => {
    const items = [
      { scope: "all", kind: "cto_copy", key: `bot.${DELETED}`, revision: "1", deleted: false },
      { scope: "all", kind: "cto_copy", key: `bot.${DELETED}.archive`, revision: "2", deleted: false },
      { scope: "all", kind: "cto_copy", key: `bot.${DELETED}.archive:abc`, revision: "3", deleted: false },
      { scope: "all", kind: "cto_copy", key: `bot.${MOVED}`, revision: "4", deleted: false },
      { scope: "all", kind: "cto_copy", key: "about-you", revision: "5", deleted: false },
    ];
    const tryRemove = vi.fn((_scope: string, _kind: string, key: string) => {
      const target = items.find((entry) => entry.key === key);
      if (target) target.deleted = true;
      return "queued" as const;
    });
    const sync = vi.fn(async () => "ready" as const);
    const result = await purgeBotVaultCopy(
      { list: () => items, tryRemove, sync } as never,
      botCopyRef({ id: DELETED, kind: "bot" }, null),
    );
    expect(result).toEqual({ removed: 3, ok: true });
    expect(tryRemove.mock.calls).toEqual([
      ["all", "cto_copy", `bot.${DELETED}`],
      ["all", "cto_copy", `bot.${DELETED}.archive`],
      ["all", "cto_copy", `bot.${DELETED}.archive:abc`],
    ]);
    // Pulls fresh state (guaranteed post-purge) before listing and pushes the queued removals afterward.
    expect(sync).toHaveBeenCalledTimes(3);

    // Offline/unavailable pull must not mark cleanup complete so a later pull retries.
    const offline = await purgeBotVaultCopy(
      { list: () => [], tryRemove: vi.fn(), sync: vi.fn(async () => "unavailable" as const) } as never,
      botCopyRef({ id: DELETED, kind: "bot" }, null),
    );
    expect(offline).toEqual({ removed: 0, ok: false });
  });

  it("persists purged tombstones across restarts, syncs vault at most once per pass, and still purges leftover data", async () => {
    const SECOND = "bot_22222222222222222222222222" as BotId;
    const disk = machineHome([DELETED, SECOND]);
    const items = [
      { scope: "all", kind: "cto_copy", key: `bot.${DELETED}`, revision: "1", deleted: false },
      { scope: "all", kind: "cto_copy", key: `bot.${SECOND}`, revision: "2", deleted: false },
    ];
    const tryRemove = vi.fn((_s: string, _k: string, key: string) => {
      const target = items.find((entry) => !entry.deleted && entry.key === key);
      if (target) target.deleted = true;
      return "queued" as const;
    });
    const sync = vi.fn(async () => "ready" as const);
    const vault = { list: () => items, tryRemove, sync };
    const deleteBotChats = vi.fn(async () => 1);
    const createRuntime = vi.fn(async () => ({ agentChatService: { deleteBotChats }, dispose: async () => {} }));

    // One brain start, until both deleted scouts count as gone; answers how many it purged.
    const runStart = async () => {
      let seen = 0;
      const bots = scope({
        listed: [],
        hostsHere: () => false,
        deleted: [DELETED, SECOND],
        tombstoned: [DELETED, SECOND],
        accountStores: () => ({ vault } as never),
        createRuntime,
        onInfo: (event) => { if (event === "bots.scope_purged") seen += 1; },
      });
      bots.start();
      await vi.waitFor(() => expect((bots as unknown as { purged: Set<BotId> }).purged.size).toBe(2));
      await bots.dispose();
      return seen;
    };

    // First start: both tombstones purged with a single vault sync for the whole pass.
    expect(await runStart()).toBe(2);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(deleteBotChats).toHaveBeenCalledTimes(2);
    expect(disk.held(DELETED)).toBe(0);
    expect(disk.held(SECOND)).toBe(0);

    // Second start: already-purged tombstones are skipped (0 boots, 0 chat deletes, 0 vault syncs).
    expect(await runStart()).toBe(0);
    expect(createRuntime).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(deleteBotChats).toHaveBeenCalledTimes(2);

    // Third start: a leftover folder or reappearing vault copy is still purged.
    const restoredFolder = path.join(homes[homes.length - 1]!, "bots", "workspaces", DELETED);
    fs.mkdirSync(restoredFolder, { recursive: true });
    items.push({ scope: "all", kind: "cto_copy", key: `bot.${SECOND}`, revision: "3", deleted: false });
    expect(await runStart()).toBe(2);
    expect(disk.held(DELETED)).toBe(0);
    expect(sync).toHaveBeenCalledTimes(2);
    expect(items.every((entry) => entry.deleted)).toBe(true);
  });
});
