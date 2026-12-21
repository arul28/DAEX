import { describe, expect, it } from "vitest";
import { createChatDeleteCascade } from "./chatDeleteCascade";

type Chat = { orchestrationParentSessionId?: string; spawnKind?: "subagent" | "peer" };

function cascadeOver(chats: Map<string, Chat>, stopTurn: (id: string) => void) {
  return createChatDeleteCascade({
    candidatesOf: () => [...chats.keys()],
    lineageOf: (id) => chats.get(id) ?? null,
    isWorkOfItsOwn: () => false,
    exists: (id) => chats.has(id),
    indexLineage: () => {},
    deleteChat: async ({ sessionId }) => {
      chats.delete(sessionId);
      return { recoverable: true };
    },
    onSubagentGoing: () => {},
    stopTurn: async (id) => stopTurn(id),
    awaitStep: async (_id, _step, work) => await work,
    deleteSubagentsElsewhere: () => {},
    logger: { warn: () => {} },
  });
}

describe("chat delete cascade races", () => {
  it("keeps a subagent the person takes over while the delete runs", async () => {
    const chats = new Map<string, Chat>([
      ["root", {}],
      ["child", { orchestrationParentSessionId: "root", spawnKind: "subagent" }],
    ]);
    const cascade = cascadeOver(chats, (id) => {
      if (id === "child") chats.set("child", { orchestrationParentSessionId: "root", spawnKind: "peer" });
    });
    await cascade.deleteSession({ sessionId: "root" });
    expect([...chats.keys()]).toEqual(["child"]);
  });

  it("takes a subagent that a stopping subagent still started", async () => {
    const chats = new Map<string, Chat>([
      ["root", {}],
      ["child", { orchestrationParentSessionId: "root", spawnKind: "subagent" }],
    ]);
    const cascade = cascadeOver(chats, (id) => {
      if (id === "child") chats.set("late", { orchestrationParentSessionId: "child", spawnKind: "subagent" });
    });
    await cascade.deleteSession({ sessionId: "root" });
    expect([...chats.keys()]).toEqual([]);
  });

  it("leaves a chat another machine asked to delete once it reports elsewhere", async () => {
    const chats = new Map<string, Chat>([
      ["child", { orchestrationParentSessionId: "new-parent", spawnKind: "subagent" }],
    ]);
    await cascadeOver(chats, () => {}).deleteSession({ sessionId: "child", onlyIfSubagentOf: "old-parent" });
    expect(chats.has("child")).toBe(true);
  });
});
