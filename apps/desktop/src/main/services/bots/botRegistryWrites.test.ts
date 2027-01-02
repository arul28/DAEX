import { describe, expect, it } from "vitest";
import { parseBotRows } from "../../../shared/botRegistry";
import type { BotHome, BotRecord } from "../../../shared/types/bots";
import { readBotRegistryChange, planBotRegistryBatch, planBotRegistryChange, prepareBotRegistryRequest, type ReadScoutCloudKeys } from "./botRegistryWrites";

const BOT_SCANNER = "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const BOT_RELEASE = "bot_bbbbbbbbbbbbbbbbbbbbbbbbbb";
const BOT_GONE = "bot_cccccccccccccccccccccccccc";
const CHAT_PIN = "chat:studio-mac:session-1";

function row(key: string, value: unknown) {
  return { scope: "all", key, value, updatedAt: "2026-12-15T00:00:00.000Z" };
}

function scannerRecord(id = BOT_SCANNER, name = "Scanner"): BotRecord {
  return {
    v: 1,
    id,
    kind: "bot",
    name,
    look: { animal: "fox", color: "orange" },
    createdAt: "2026-12-14T00:00:00.000Z",
    createdBy: { kind: "person" },
  };
}

describe("bots.groups account row", () => {
  it("reads groups in order, drops gone scouts and keeps chat members, and survives a deleted group", () => {
    const parsed = parseBotRows([
      row(`bots.bot.${BOT_SCANNER}`, scannerRecord()),
      row(`bots.bot.${BOT_RELEASE}`, scannerRecord(BOT_RELEASE, "Release")),
      row(`bots.deleted.${BOT_GONE}`, { v: 1, deletedAt: "2026-12-14T12:00:00.000Z" }),
      row("bots.groups", {
        v: 1,
        groups: [
          { id: "grp_release01", name: "Release", members: [BOT_GONE, BOT_RELEASE, CHAT_PIN] },
          { id: "grp_daily002", name: "  Daily   work ", collapsed: true, members: [BOT_SCANNER, BOT_RELEASE] },
          // Malformed and repeated entries are dropped; an unknown version reads as no groups.
          { id: "bad id", name: "Broken", members: [BOT_SCANNER] },
          { id: "grp_release01", name: "Duplicate", members: [] },
        ],
      }),
      // A row a client removed reads as no groups.
      row("bots.groups.old", { v: 1, groups: [] }),
    ]);
    expect(parsed.groups).toEqual([
      { id: "grp_release01", name: "Release", members: [BOT_RELEASE, CHAT_PIN] },
      { id: "grp_daily002", name: "Daily work", collapsed: true, members: [BOT_SCANNER] },
    ]);
    expect(parseBotRows([row("bots.groups", { v: 2, groups: [] })]).groups).toEqual([]);
  });

  it("accepts a whole-list group write only when every group reads back, and plans it as one account row", () => {
    const value = {
      v: 1,
      groups: [
        { id: "grp_release01", name: "Release", members: [BOT_RELEASE, CHAT_PIN] },
        { id: "grp_daily002", name: "Daily", collapsed: true, members: [] },
      ],
    };
    const change = readBotRegistryChange({ part: "groups", value });
    expect(change).toEqual({ part: "groups", value });
    expect(planBotRegistryChange(change, null)).toEqual([{ scope: "all", key: "bots.groups", value }]);

    for (const bad of [
      { v: 1, groups: [{ id: "not-a-group", name: "Release", members: [] }] },
      { v: 1, groups: [{ id: "grp_release01", name: " ", members: [] }] },
      { v: 1, groups: [{ id: "grp_release01", name: "Release", members: ["not-a-pin"] }] },
      { v: 1, groups: [{ id: "grp_release01", name: "Release", members: [CHAT_PIN, CHAT_PIN] }] },
    ]) {
      expect(() => readBotRegistryChange({ part: "groups", value: bad })).toThrow(/can't be saved/);
    }
  });

  it("refuses a group row past a limit or the account settings size ceiling", () => {
    const tooManyMembers = {
      v: 1,
      groups: [{ id: "grp_release01", name: "Release", members: Array.from({ length: 201 }, (_, i) => `chat:studio-mac:session-${i}`) }],
    };
    expect(() => readBotRegistryChange({ part: "groups", value: tooManyMembers })).toThrow(/200 items/);

    const oversized = {
      v: 1,
      groups: Array.from({ length: 30 }, (_, group) => ({
        id: `grp_${String(group).padStart(8, "0")}`,
        name: `Group ${group}`,
        members: Array.from({ length: 16 }, (_, item) => `chat:machine-key-${group}:session-${item}`),
      })),
    };
    expect(JSON.stringify(oversized).length).toBeGreaterThan(16_000);
    expect(() => readBotRegistryChange({ part: "groups", value: oversized })).toThrow(/too large to sync/);
  });
});

describe("bots.brain API-key route", () => {
  const modelId = "anthropic/claude-opus-5-6";

  it("reads and writes only the native default-key flag, never a credential id", () => {
    const parsed = parseBotRows([
      row(`bots.bot.${BOT_SCANNER}`, scannerRecord()),
      row(`bots.brain.${BOT_SCANNER}`, { modelId, reasoningEffort: "high", useApiKey: true, credentialId: "secret-id", apiKey: "sk-never" }),
    ]);
    expect(parsed.bots[0]?.brain).toEqual({ modelId, reasoningEffort: "high", useApiKey: true });

    expect(readBotRegistryChange({ part: "brain", botId: BOT_SCANNER, value: { modelId, reasoningEffort: "high", useApiKey: true } }))
      .toEqual({ part: "brain", botId: BOT_SCANNER, value: { modelId, reasoningEffort: "high", useApiKey: true } });
    expect(() => readBotRegistryChange({
      part: "brain",
      botId: BOT_SCANNER,
      value: { modelId, reasoningEffort: "high", useApiKey: true, credentialId: "secret-id" },
    })).toThrow(/can't be saved/);
    expect(() => readBotRegistryChange({
      part: "brain",
      botId: BOT_SCANNER,
      value: { modelId: "opencode/anthropic/claude-sonnet-5", reasoningEffort: "high", useApiKey: true },
    })).toThrow(/native Claude or Codex/);
  });

  it("does not treat an arbitrary local credential row as the default-key opt-in", () => {
    const parsed = parseBotRows([
      row(`bots.bot.${BOT_SCANNER}`, scannerRecord()),
      row(`bots.brain.${BOT_SCANNER}`, { modelId: "claude:work:claude-opus-5-6", reasoningEffort: null, useApiKey: true }),
    ]);
    expect(parsed.bots[0]?.brain).toEqual({ modelId: "claude:work:claude-opus-5-6", reasoningEffort: null });
  });
});

describe("a batch and the Cloud subscription rule", () => {
  const SUBSCRIPTION_MODEL = "anthropic/claude-opus-5-6";
  const cloudHome: BotHome = { kind: "cloud", instanceId: "inst_cloud", deviceId: "dev_cloud", machineKey: "key_cloud", name: "DAEX Cloud", chosenAt: "2026-12-15T00:00:00.000Z" };
  const machineHome: BotHome = { kind: "machine", deviceId: "dev_mac", name: "Studio", chosenAt: "2026-12-15T00:00:00.000Z" };
  /** Rows as planned: the next batch reads them as the account would hold them. */
  const stored = (planned: Awaited<ReturnType<typeof planBotRegistryBatch>>) => planned.map((entry) => ({ ...entry, updatedAt: "2026-12-15T00:00:01.000Z" }));

  it("takes a subscription model on a Cloud home only while that plan is on, reading the home row a creation's earlier step wrote", async () => {
    // A new scout's home is written first; its model step then sees that home.
    const home = await planBotRegistryBatch([{ part: "home", botId: BOT_SCANNER, value: cloudHome }], []);
    expect(() => planBotRegistryBatch([{ part: "brain", botId: BOT_SCANNER, value: { modelId: SUBSCRIPTION_MODEL, reasoningEffort: null } }], stored(home)))
      .toThrow(/can't use a Claude subscription/);
    const withPlan = (enabled: boolean) => planBotRegistryBatch(
      [{ part: "brain", botId: BOT_SCANNER, value: { modelId: SUBSCRIPTION_MODEL, reasoningEffort: null } }], stored(home),
      { readCloudKeys: async () => ({ unknown: false, signIns: [{ id: "claude-setup", method: "key", saved: false, enabled }] }) },
    );
    await expect(withPlan(false)).rejects.toThrow(/can't use a Claude subscription/);
    expect(await withPlan(true)).toHaveLength(1);
  });

  const key = { id: "claude", method: "key", saved: true, eligibleForExplicitUse: true } as const;
  const readCloudKeys: ReadScoutCloudKeys = async () => ({ unknown: false, signIns: [key] });

  it("keeps a Cloud key choice off a personal home, even if the Scout moved during the key check", async () => {
    const rowsFor = (home: BotHome) => [
      row(`bots.bot.${BOT_SCANNER}`, scannerRecord()),
      row(`bots.home.${BOT_SCANNER}`, home),
    ];
    const read = (home: BotHome) => ({ ok: true as const, value: rowsFor(home) });
    const brain = { modelId: SUBSCRIPTION_MODEL, reasoningEffort: null, useApiKey: true };
    const choice = { part: "brain", botId: BOT_SCANNER, value: { ...brain, cloudOnly: true } };
    const saved = await prepareBotRegistryRequest(choice, async () => read(cloudHome), readCloudKeys);
    expect(saved.ok && saved.value.rows.map((entry) => entry.value)).toEqual([brain]);
    const refused = { ok: false, rejected: true };
    expect(await prepareBotRegistryRequest(choice, async () => read(machineHome), readCloudKeys)).toMatchObject(refused);
    let current = cloudHome as BotHome;
    expect(await prepareBotRegistryRequest(choice, async () => read(current), async () => {
      current = machineHome;
      return readCloudKeys();
    })).toMatchObject(refused);
    const existing = { part: "create", botId: BOT_SCANNER, value: { record: scannerRecord(), home: cloudHome, brain } };
    expect(await prepareBotRegistryRequest(existing, async () => read(machineHome), readCloudKeys)).toMatchObject(refused);
  });

  it("checks the explicit route on creation and leaves personal and custom routes independent of Cloud keys", async () => {
    const create = {
      part: "create", botId: BOT_SCANNER,
      value: { record: scannerRecord(), home: cloudHome, brain: { modelId: SUBSCRIPTION_MODEL, reasoningEffort: null, useApiKey: true } },
    };
    const read = async () => ({ ok: true as const, value: [] });
    const result = await prepareBotRegistryRequest(create, read, readCloudKeys);
    expect(result.ok && result.value.rows.map((item) => item.key)).toEqual([
      `bots.home.${BOT_SCANNER}`, `bots.brain.${BOT_SCANNER}`, `bots.bot.${BOT_SCANNER}`,
    ]);
    for (const status of [
      { unknown: true, signIns: [key] },
      { unknown: false, signIns: [{ ...key, id: "codex" as const }] },
      { unknown: false, signIns: [{ ...key, saved: false }] },
      { unknown: false, signIns: [{ ...key, rejectedAt: "2026-12-15" }] },
      { unknown: false, signIns: [{ ...key, eligibleForExplicitUse: false }] },
      { unknown: false, signIns: [{ ...key, eligibleForExplicitUse: undefined }] },
    ]) {
      expect(await prepareBotRegistryRequest(create, read, async () => status)).toMatchObject({ ok: false, rejected: true });
    }
    const onCloud = stored(await planBotRegistryBatch([{ part: "home", botId: BOT_SCANNER, value: cloudHome }], []));
    expect(() => planBotRegistryBatch([{ part: "brain", botId: BOT_SCANNER, value: { modelId: "claude:work:claude-opus-5-6", reasoningEffort: null } }], onCloud)).not.toThrow();
    const onMachine = stored(await planBotRegistryBatch([{ part: "home", botId: BOT_SCANNER, value: machineHome }], []));
    expect(() => planBotRegistryBatch([{ part: "brain", botId: BOT_SCANNER, value: { modelId: SUBSCRIPTION_MODEL, reasoningEffort: null } }], onMachine)).not.toThrow();
  });

  it("checks a move onto Cloud, but not a cloud-to-cloud transfer of a legacy scout", () => {
    const rows = [
      row(`bots.bot.${BOT_SCANNER}`, scannerRecord()),
      row(`bots.home.${BOT_SCANNER}`, machineHome),
      row(`bots.brain.${BOT_SCANNER}`, { modelId: SUBSCRIPTION_MODEL, reasoningEffort: null }),
    ];
    const move = [{ part: "home" as const, botId: BOT_SCANNER, value: cloudHome }];
    expect(() => planBotRegistryBatch(move, rows)).toThrow(/can't use a Claude subscription/);
    expect(() => planBotRegistryBatch(move, rows, { cloudTransfer: true })).not.toThrow();
    const existing = [...rows, { ...row(`bots.home.${BOT_SCANNER}`, { ...cloudHome, instanceId: "old" }), updatedAt: "2026-12-20" }];
    expect(() => planBotRegistryBatch(move, existing)).toThrow();
    expect(() => planBotRegistryBatch(move, existing, { cloudTransfer: true })).not.toThrow();
    expect(() => planBotRegistryBatch([...move, { part: "brain", botId: BOT_SCANNER, value: { modelId: SUBSCRIPTION_MODEL, reasoningEffort: null } }], existing, { cloudTransfer: true })).toThrow();
  });

  it("does not check a write that leaves a Cloud scout's home and model alone", () => {
    const rows = [
      row(`bots.bot.${BOT_SCANNER}`, scannerRecord()),
      row(`bots.home.${BOT_SCANNER}`, cloudHome),
      row(`bots.brain.${BOT_SCANNER}`, { modelId: SUBSCRIPTION_MODEL, reasoningEffort: null }),
    ];
    expect(() => planBotRegistryBatch([{ part: "bot", botId: BOT_SCANNER, value: scannerRecord(BOT_SCANNER, "Renamed") }], rows)).not.toThrow();
    // A model change on a Cloud scout is checked even though the home is not.
    expect(() => planBotRegistryBatch([{ part: "brain", botId: BOT_SCANNER, value: { modelId: SUBSCRIPTION_MODEL, reasoningEffort: "high" } }], rows))
      .toThrow(/can't use a Claude subscription/);
  });

  it("refuses the whole batch when one change is refused", () => {
    expect(() => planBotRegistryBatch([
      { part: "home", botId: BOT_SCANNER, value: cloudHome },
      { part: "brain", botId: BOT_SCANNER, value: { modelId: SUBSCRIPTION_MODEL, reasoningEffort: null } },
    ], [])).toThrow(/can't use a Claude subscription/);
  });
});
