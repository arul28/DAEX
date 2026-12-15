import { describe, expect, it } from "vitest";
import { parseBotRows } from "../../../shared/botRegistry";
import { readBotRegistryChange, planBotRegistryChange } from "./botRegistryWrites";

const BOT_SCANNER = "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const BOT_RELEASE = "bot_bbbbbbbbbbbbbbbbbbbbbbbbbb";
const BOT_GONE = "bot_cccccccccccccccccccccccccc";
const CHAT_PIN = "chat:studio-mac:session-1";

function row(key: string, value: unknown) {
  return { scope: "all", key, value, updatedAt: "2026-12-15T00:00:00.000Z" };
}

function scannerRecord(id = BOT_SCANNER, name = "Scanner") {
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
});
